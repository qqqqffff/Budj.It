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

    struct Tokens: Codable {
        var accessToken: String
        var refreshToken: String
        var expiresAt: Date
        /// From Apple or Google sign-in: only Keycloak itself renews these. Nil in
        /// what earlier versions stored.
        var isSocial: Bool?
        /// When the refresh token runs out, if that is known.
        var refreshExpiresAt: Date?
        /// Whether these have opened Budj.It. Until then a sign-in isn't finished, and
        /// may even belong to someone who has no account yet.
        var hasOpened: Bool?

        func resumable(at now: Date = .now) -> Resumable {
            guard hasOpened == true else { return .none }
            if let refreshExpiresAt, refreshExpiresAt <= now { return .expired }
            return .available(name: claims?.preferred_username)
        }

        struct Claims: Decodable {
            struct Access: Decodable { let roles: [String] }
            let realm_access: Access?
            let preferred_username: String?
        }

        var claims: Claims? {
            guard let payload = accessToken.split(separator: ".").dropFirst().first, let data = Data(base64URL: String(payload)) else { return nil }
            return try? JSONDecoder().decode(Claims.self, from: data)
        }
    }

    /// Whether Face ID is enough to sign in again on this device.
    enum Resumable: Equatable {
        case none, expired
        case available(name: String?)
    }

    /// The code of the error thrown when the refresh token is no longer good.
    static let expiredCode = "session_expired"

    private struct TokenReply: Decodable {
        let accessToken: String
        let refreshToken: String
        let expiresIn: Double
        var refreshExpiresIn: Double?

        var tokens: Tokens {
            // A minute early, so a token never runs out on its way.
            Tokens(
                accessToken: accessToken, refreshToken: refreshToken, expiresAt: .now + expiresIn - 60,
                refreshExpiresAt: refreshExpiresIn.flatMap { $0 > 0 ? .now + $0 : nil } // 0 means never
            )
        }
    }

    private static let store = KeychainItem(service: "apollo.session", account: baseURL.absoluteString)
    private var tokens: Tokens?
    private var refreshing: Task<Tokens, Error>?

    init() {
        tokens = Self.store.load().flatMap { try? JSONDecoder().decode(Tokens.self, from: Data($0.utf8)) }
    }

    var isSignedIn: Bool { tokens != nil }
    var resumable: Resumable { tokens?.resumable() ?? .none }

    /// Budj.It was opened with this session, so Face ID may do so again.
    func markOpened() {
        guard var tokens, tokens.hasOpened != true else { return }
        tokens.hasOpened = true
        keep(tokens)
    }

    /// Whether the account's roles include premium (or admin, which implies it).
    var isPremium: Bool {
        let roles = tokens?.claims?.realm_access?.roles ?? []
        return roles.contains("premium") || roles.contains("admin")
    }

    func signIn(email: String, password: String) async throws {
        struct Body: Encodable { let email, password: String }
        let reply: TokenReply = try await Self.call("POST", "mobile/auth/login", body: Body(email: email, password: password))
        keep(reply.tokens)
    }

    /// Signs in with a passkey alone. Returns recovery codes if the account had
    /// none, and whether the passkey is on another device.
    func signIn(passkeyFor email: String) async throws -> (recoveryCodes: [String], isFromAnotherDevice: Bool) {
        struct Reply: Decodable { let recoveryCodes: [String]? }
        let options: PasskeyOptions = try await Self.call("POST", "mobile/auth/passkey/options", body: ["email": email])
        let credential = try await Passkeys.confirm(options)
        let reply: Both<TokenReply, Reply> = try await Self.call("POST", "mobile/auth/passkey", body: PasskeyAnswer(token: options.token ?? "", credential: credential))
        keep(reply.first.tokens)
        return (reply.second.recoveryCodes ?? [], credential.isFromAnotherDevice)
    }

    /// Finishes signing in with Apple or Google.
    func signIn(with provider: SocialProvider, code: String, verifier: String) async throws {
        try await keepTokens(code: code, verifier: verifier)
        do {
            // Whoever has a second factor has an account. Anyone else may be new here:
            // Apollo then refuses, and removes what Keycloak had just created.
            guard try await !factorStatus().enrolled else { return }
            let _: Nothing = try await send("POST", "mobile/auth/session")
        } catch let error as APIError where error.status == 403 && error.code == nil {
            forget()
            throw APIError(status: 403, message: "No Apollo SFS account uses this \(provider.name) account’s email. Create an account first, or sign in with your password.")
        } catch {
            await signOut()
            throw error
        }
    }

    /// Starts signing up with Apple or Google. Keycloak has a user from here on,
    /// but there is no account until `startSignup` is paid for.
    func beginSignup(code: String, verifier: String) async throws -> SocialIdentity {
        try await keepTokens(code: code, verifier: verifier)
        do {
            return try await send("GET", "auth/signup/social")
        } catch {
            await discardSignup()
            throw error
        }
    }

    func startSignup(username: String, plan: PremiumPlan, _ checkout: CheckoutFields) async throws -> Signup {
        try await send("POST", "auth/signup/social", body: WithCheckout(form: ["username": username, "plan": plan.plan], checkout: checkout))
    }

    /// Leaves nothing behind of a sign-up that wasn't started: without an invitation,
    /// Apollo answers this by deleting a user that has no account.
    func discardSignup() async {
        _ = try? await send("POST", "mobile/auth/session") as Nothing
        forget()
    }

    private func keepTokens(code: String, verifier: String) async throws {
        let reply: TokenReply = try await SocialSignIn.tokens(code: code, verifier: verifier)
        var new = reply.tokens
        new.isSocial = true
        keep(new)
    }

    func signOut() async {
        // Forgets this session's second factor; a password's tokens are simply dropped.
        if tokens != nil { _ = try? await send("POST", "auth/logout") as Nothing }
        if let tokens, tokens.isSocial == true { await SocialSignIn.end(tokens.refreshToken) }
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
            let reply: TokenReply = old.isSocial == true
                ? try await SocialSignIn.refresh(old.refreshToken)
                : try await Self.call("POST", "mobile/auth/refresh", body: ["refresh_token": old.refreshToken])
            var new = reply.tokens
            new.isSocial = old.isSocial
            new.hasOpened = old.hasOpened
            return new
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
            throw APIError(status: 401, message: "Your session has expired. Please sign in again.", code: Self.expiredCode)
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

/// Two readings of one answer.
private struct Both<First: Decodable, Second: Decodable>: Decodable {
    let first: First
    let second: Second

    init(from decoder: Decoder) throws {
        first = try First(from: decoder)
        second = try Second(from: decoder)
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
