//
//  ApolloSession.swift
//  Budj.It
//
//  Accounts live in Apollo SFS. The app signs in there with its API, and trades
//  that for a Budj.It session (auth_handoff.md).
//

import Foundation

/// Apollo's signed-in session on this device. It outlives Budj.It's own, so a
/// new one can be had without asking for the password again.
actor ApolloSession {
    /// Debug builds accept `-ApolloURL http://localhost:5174`.
    static let baseURL: URL = {
        #if DEBUG
        if let text = UserDefaults.standard.string(forKey: "ApolloURL"), let url = URL(string: text) { return url }
        #endif
        return URL(string: "https://apollo-sfs.com")!
    }()

    private struct Tokens: Codable {
        var accessToken: String
        var refreshToken: String
        var expiresAt: Date
    }

    private struct TokenReply: Decodable {
        let accessToken: String
        let refreshToken: String
        let expiresIn: Double

        var tokens: Tokens {
            // A minute early, so a token never runs out on its way.
            Tokens(accessToken: accessToken, refreshToken: refreshToken, expiresAt: .now + expiresIn - 60)
        }
    }

    private static let store = KeychainItem(service: "apollo.session", account: baseURL.absoluteString)
    private var tokens: Tokens?
    private var refreshing: Task<Tokens, Error>?

    init() {
        tokens = Self.store.load().flatMap { try? JSONDecoder().decode(Tokens.self, from: Data($0.utf8)) }
    }

    var isSignedIn: Bool { tokens != nil }

    /// Whether the account's roles include premium (or admin, which implies it).
    var isPremium: Bool {
        guard let payload = tokens?.accessToken.split(separator: ".").dropFirst().first,
              let data = Data(base64URL: String(payload)) else { return false }
        struct Claims: Decodable {
            struct Access: Decodable { let roles: [String] }
            let realm_access: Access?
        }
        let roles = (try? JSONDecoder().decode(Claims.self, from: data))?.realm_access?.roles ?? []
        return roles.contains("premium") || roles.contains("admin")
    }

    func signIn(email: String, password: String) async throws {
        struct Body: Encodable { let email, password: String }
        let reply: TokenReply = try await Self.call("POST", "mobile/auth/login", body: Body(email: email, password: password))
        keep(reply.tokens)
    }

    func signOut() async {
        // Forgets this session's second factor; the tokens are simply dropped.
        if tokens != nil { _ = try? await send("POST", "auth/logout") as Nothing }
        forget()
    }

    func forget() {
        refreshing?.cancel()
        refreshing = nil
        tokens = nil
        Self.store.delete()
    }

    /// Fetches new tokens, for instance to pick up a role that was just granted.
    func refresh() async throws {
        _ = try await renewed()
    }

    func send<T: Decodable>(_ method: String, _ path: String, body: (any Encodable)? = nil) async throws -> T {
        guard var current = tokens else { throw APIError(status: 401, message: "Please sign in again.") }
        if current.expiresAt < .now { current = try await renewed() }
        do {
            return try await Self.call(method, path, token: current.accessToken, body: body)
        } catch let error as APIError where error.status == 401 {
            return try await Self.call(method, path, token: try await renewed().accessToken, body: body)
        }
    }

    /// Each refresh token works once, so everyone waits for the same renewal.
    private func renewed() async throws -> Tokens {
        if let refreshing { return try await refreshing.value }
        guard let old = tokens else { throw APIError(status: 401, message: "Please sign in again.") }
        let task = Task {
            let reply: TokenReply = try await Self.call("POST", "mobile/auth/refresh", body: ["refresh_token": old.refreshToken])
            return reply.tokens
        }
        refreshing = task
        defer { refreshing = nil }
        do {
            let new = try await task.value
            guard tokens?.refreshToken == old.refreshToken else { throw CancellationError() } // signed out meanwhile
            keep(new)
            return new
        } catch let error as APIError where error.status == 401 || error.status == 400 {
            forget()
            throw APIError(status: 401, message: "Your session has ended. Please sign in again.")
        }
    }

    private func keep(_ new: Tokens) {
        tokens = new
        if let data = try? JSONEncoder().encode(new) { Self.store.save(String(decoding: data, as: UTF8.self)) }
    }

    /// A request to Apollo's API, on its own or on behalf of the signed-in user.
    static func call<T: Decodable>(_ method: String, _ path: String, token: String? = nil, body: (any Encodable)? = nil) async throws -> T {
        var request = URLRequest(url: baseURL.appending(path: "api/v1/\(path)"))
        request.httpMethod = method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = try APIClient.encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await APIClient.perform(request)
        guard (200..<300).contains(response.statusCode) else {
            throw APIClient.error(status: response.statusCode, body: data, retryAfter: response.value(forHTTPHeaderField: "Retry-After"))
        }
        if let nothing = Nothing() as? T { return nothing }
        do {
            return try APIClient.decoder.decode(T.self, from: data)
        } catch {
            throw APIError(status: 0, message: "Apollo SFS sent something this version of the app can’t read. Try updating the app.")
        }
    }
}

/// For answers that carry nothing worth reading.
struct Nothing: Decodable {
    init() {}
    init(from decoder: Decoder) throws {}
}

extension Data {
    init?(base64URL text: String) {
        var text = text.replacing("-", with: "+").replacing("_", with: "/")
        text += String(repeating: "=", count: (4 - text.count % 4) % 4)
        self.init(base64Encoded: text)
    }

    var base64URL: String {
        base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }
}
