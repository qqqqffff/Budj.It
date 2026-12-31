//
//  Handoff.swift
//  Budj.It
//
//  Turns an Apollo session into a Budj.It one. The app takes the same steps as a
//  browser on the website, so the server needs no second way in.
//

import Foundation

enum Handoff {
    /// Why the server did not open a session, from its `/login?error=` redirect.
    enum Refusal: String, Error {
        /// The account needs premium.
        case premium
        /// The account lacks the role this server asks for.
        case access
        /// No recent second factor.
        case mfa
        case unavailable
        case other
    }

    /// Returns the session cookie's value.
    static func run(_ apollo: ApolloSession) async throws -> String {
        let start = try await get(APIClient.baseURL.appending(path: "api/v1/auth/start").appending(queryItems: [.init(name: "next", value: "/")]))
        guard let back = returnAddress(in: start.location) else { throw Refusal.unavailable }

        struct Code: Decodable { let code: String }
        let code: Code = try await apollo.send("POST", "auth/handoff", body: ["audience": "budjit"])

        let end = try await get(back.appending(queryItems: [.init(name: "code", value: code.code)]), cookies: start.cookies)
        if let session = end.cookies.first(where: { $0.name == APIClient.cookieName && !$0.value.isEmpty }) { return session.value }
        throw refusal(in: end.location)
    }

    /// Where Apollo would send the browser. The one-time code goes to this
    /// address, so it has to be on Budj.It's own server.
    static func returnAddress(in location: String?, server: URL = APIClient.baseURL) -> URL? {
        guard let location, let items = URLComponents(string: location)?.queryItems,
              let text = items.first(where: { $0.name == "return" })?.value, let url = URL(string: text),
              url.scheme == server.scheme, url.host() == server.host(), url.port == server.port else { return nil }
        return url
    }

    static func refusal(in location: String?) -> Refusal {
        let reason = location.flatMap { URLComponents(string: $0)?.queryItems?.first { $0.name == "error" }?.value }
        return reason.flatMap(Refusal.init) ?? .other
    }

    private static func get(_ url: URL, cookies: [HTTPCookie] = []) async throws -> (location: String?, cookies: [HTTPCookie]) {
        var request = URLRequest(url: url)
        for (name, value) in HTTPCookie.requestHeaderFields(with: cookies) { request.setValue(value, forHTTPHeaderField: name) }
        let (_, response) = try await APIClient.perform(request, followingRedirects: false)
        if response.statusCode == 429 { throw APIError(status: 429, message: "Too many sign-ins. Please wait a minute and try again.") }
        let headers = response.allHeaderFields as? [String: String] ?? [:]
        return (response.value(forHTTPHeaderField: "Location"), HTTPCookie.cookies(withResponseHeaderFields: headers, for: url))
    }
}
