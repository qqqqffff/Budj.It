//
//  APIClient.swift
//  Budj.It
//
//  Talks to the same /api/v1 as the website, with the same session cookie.
//

import Foundation

struct APIError: LocalizedError {
    /// 0 when the server could not be reached.
    let status: Int
    let message: String
    var retryAfter: Int?
    /// A refusal the app handles itself, e.g. `terms_required`.
    var code: String?

    var errorDescription: String? { message }
}

struct APIClient {
    let token: String
    /// Set for requests nobody asked for, such as polling: they must not keep an
    /// idle session alive (AGENTS.md).
    var isBackground = false

    /// The website's origin. Debug builds accept `-BudjitURL http://localhost:5173`.
    static let baseURL: URL = {
        #if DEBUG
        if let text = UserDefaults.standard.string(forKey: "BudjitURL"), let url = URL(string: text) { return url }
        #endif
        return URL(string: "https://budjit.apollo-sfs.com")!
    }()

    /// server/src/sessions.ts: `__Host-` pins the cookie to the secure host.
    static var cookieName: String { baseURL.scheme == "https" ? "__Host-budjit" : "budjit" }

    /// Scheme, host and port, as a browser would send it.
    private static var origin: String {
        let port = baseURL.port.map { ":\($0)" } ?? ""
        return "\(baseURL.scheme ?? "https")://\(baseURL.host() ?? "")\(port)"
    }

    /// Nothing financial is cached on disk, and the cookie is only what we set.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = 90 // a live bank refresh is slow
        return URLSession(configuration: config)
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        return encoder
    }()

    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try decode(await send("GET", path, query: query))
    }

    func post<T: Decodable>(_ path: String, query: [String: String] = [:], body: (any Encodable)? = nil) async throws -> T {
        try decode(await send("POST", path, query: query, body: body))
    }

    @discardableResult
    func send(_ method: String, _ path: String, query: [String: String] = [:], body: (any Encodable)? = nil) async throws -> Data {
        var url = Self.baseURL.appending(path: "api/v1/\(path)")
        if !query.isEmpty { url.append(queryItems: query.map { URLQueryItem(name: $0.key, value: $0.value) }) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("\(Self.cookieName)=\(token)", forHTTPHeaderField: "Cookie")
        // The server refuses cookie-authenticated changes without its own origin.
        request.setValue(Self.origin, forHTTPHeaderField: "Origin")
        if isBackground { request.setValue("1", forHTTPHeaderField: "X-Background") }
        if let body {
            request.httpBody = try Self.encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let (data, http) = try await Self.perform(request)
        guard (200..<300).contains(http.statusCode) else {
            throw Self.error(status: http.statusCode, body: data, retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
        }
        return data
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
        ) async -> URLRequest? { nil }
    }

    /// Sends a request to Budj.It or Apollo SFS.
    static func perform(_ request: URLRequest, followingRedirects: Bool = true) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request, delegate: followingRedirects ? nil : NoRedirects())
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw APIError(status: 0, message: "Budj.It could not be reached. Check your connection and try again.")
        }
        guard let http = response as? HTTPURLResponse else {
            throw APIError(status: 0, message: "Something went wrong.")
        }
        return (data, http)
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try Self.decoder.decode(T.self, from: data)
        } catch {
            throw APIError(status: 0, message: "Budj.It sent something this version of the app can’t read. Try updating the app.")
        }
    }

    /// The server's own sentence when it sent one, as on the website.
    static func error(status: Int, body: Data, retryAfter: String?) -> APIError {
        struct Body: Decodable {
            let error: String
            let code: String?
            let comments: String?
        }
        let body = try? JSONDecoder().decode(Body.self, from: body)
        var message = "Something went wrong (\(status))."
        if let text = body?.error, let first = text.first {
            message = first.uppercased() + text.dropFirst()
            if !message.hasSuffix(".") { message += "." }
        }
        // Apollo names a ban or suspension instead of describing it.
        if let restriction = body?.error, ["banned", "suspended"].contains(restriction) {
            message = ["Your Apollo SFS account is \(restriction).", body?.comments ?? "", "Write to support@apollo-sfs.com to have it reviewed."]
                .filter { !$0.isEmpty }.joined(separator: " ")
            return APIError(status: status, message: message, code: restriction)
        }
        return APIError(status: status, message: message, retryAfter: retryAfter.flatMap(Int.init), code: body?.code)
    }
}
