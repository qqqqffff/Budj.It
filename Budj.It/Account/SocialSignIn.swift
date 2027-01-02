//
//  SocialSignIn.swift
//  Budj.It
//
//  Signing in to Apollo SFS with Apple or Google, the way Apollo's own app does
//  it (its mobile/src/api/oidc.ts): an authorization code with PKCE, for Apollo's
//  public mobile client. Nobody sees a Keycloak page; it forwards to the provider.
//

import AuthenticationServices
import CryptoKit
import SwiftUI

enum SocialProvider: String, CaseIterable, Identifiable {
    case apple, google

    var id: Self { self }
    var name: String { self == .apple ? "Apple" : "Google" }
}

/// One attempt. Its secrets tie the answer to this request, and are used once.
struct SocialSignIn {
    let provider: SocialProvider
    let state = Self.randomText()
    let verifier = Self.randomText()

    /// Debug builds accept `-KeycloakURL http://localhost:8180`.
    private static let realm: URL = {
        var server = URL(string: "https://auth.apollo-sfs.com")!
        #if DEBUG
        if let text = UserDefaults.standard.string(forKey: "KeycloakURL"), let url = URL(string: text) { server = url }
        #endif
        return server.appending(path: "realms/apollo-sfs-realm/protocol/openid-connect")
    }()
    private static let client = "apollo-sfs-mobile"
    /// The only address this client may return to. The system hands it to the app
    /// that opened the page, so Apollo's own app can't receive it instead.
    private static let scheme = "apollosfs"
    private static let redirect = "\(scheme)://oauthredirect"

    /// Where the browser goes.
    var url: URL {
        Self.realm.appending(path: "auth").appending(queryItems: [
            .init(name: "client_id", value: Self.client),
            .init(name: "redirect_uri", value: Self.redirect),
            .init(name: "response_type", value: "code"),
            .init(name: "scope", value: "openid profile email"),
            .init(name: "kc_idp_hint", value: provider.rawValue),
            .init(name: "prompt", value: "login"),
            .init(name: "state", value: state),
            .init(name: "code_challenge", value: Data(SHA256.hash(data: Data(verifier.utf8))).base64URL),
            .init(name: "code_challenge_method", value: "S256"),
        ])
    }

    /// Shows the provider's page. Nil when it was closed.
    @MainActor
    func open(in browser: WebAuthenticationSession) async throws -> URL? {
        do {
            // Ephemeral: on a shared device, nobody is signed in by someone else's cookies.
            return try await browser.authenticate(using: url, callback: .customScheme(Self.scheme), preferredBrowserSession: .ephemeral, additionalHeaderFields: [:])
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            return nil
        }
    }

    /// The one-time code, if this is the answer to this attempt.
    func code(from answer: URL) throws -> String {
        let items = URLComponents(url: answer, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard value("state") == state, let code = value("code"), !code.isEmpty else {
            throw APIError(status: 0, message: "Signing in with \(provider.name) didn’t finish. Please try again.")
        }
        return code
    }

    // MARK: Keycloak's tokens

    /// These belong to the mobile client, so Apollo's API can't renew or end them.
    static func tokens<T: Decodable>(code: String, verifier: String) async throws -> T {
        try await post("token", ["grant_type": "authorization_code", "code": code, "code_verifier": verifier, "redirect_uri": redirect])
    }

    static func refresh<T: Decodable>(_ refreshToken: String) async throws -> T {
        try await post("token", ["grant_type": "refresh_token", "refresh_token": refreshToken])
    }

    static func end(_ refreshToken: String) async {
        _ = try? await post("logout", ["refresh_token": refreshToken]) as Nothing
    }

    private static func post<T: Decodable>(_ path: String, _ fields: [String: String]) async throws -> T {
        var form = URLComponents()
        form.queryItems = fields.merging(["client_id": client]) { $1 }.map { URLQueryItem(name: $0.key, value: $0.value) }
        var request = URLRequest(url: realm.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        // A form reads a bare "+" as a space.
        request.httpBody = Data((form.percentEncodedQuery ?? "").replacing("+", with: "%2B").utf8)
        let (data, response) = try await APIClient.perform(request)
        guard (200..<300).contains(response.statusCode) else {
            // Its own words, such as "invalid_grant", are not for people.
            throw APIError(status: response.statusCode, message: "That sign-in didn’t finish. Please try again.")
        }
        if let nothing = Nothing() as? T { return nothing }
        do {
            return try APIClient.decoder.decode(T.self, from: data)
        } catch {
            throw APIError(status: 0, message: "Apollo SFS sent something this version of the app can’t read. Try updating the app.")
        }
    }

    private static func randomText() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64URL
    }
}

// MARK: Buttons

/// "Sign in with Apple" and "Sign in with Google", as on Apollo SFS's login page.
struct SocialButtons: View {
    var verb = "Sign in"
    var providers = SocialProvider.allCases
    let action: (SocialProvider, WebAuthenticationSession) async -> Void
    @Environment(SignInModel.self) private var flow
    @Environment(\.webAuthenticationSession) private var browser

    var body: some View {
        VStack(spacing: 10) {
            ForEach(providers) { provider in
                Button { Task { await action(provider, browser) } } label: {
                    HStack(spacing: 10) {
                        SocialLogo(provider: provider)
                        Text("\(verb) with \(provider.name)")
                    }
                }
                .buttonStyle(SocialButtonStyle(isDark: provider == .apple))
            }
        }
        .disabled(flow.isBusy)
    }
}

struct SocialLogo: View {
    let provider: SocialProvider

    var body: some View {
        Group {
            switch provider {
            case .apple: Image(systemName: "apple.logo")
            case .google: Image(.googleLogo).resizable().frame(width: 16, height: 16)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Between the form and the buttons.
struct OrDivider: View {
    var body: some View {
        HStack(spacing: 12) {
            Rectangle().fill(Theme.border).frame(height: 1)
            Text("or").font(.caption).foregroundStyle(Theme.textSecondary)
            Rectangle().fill(Theme.border).frame(height: 1)
        }
        .accessibilityHidden(true)
    }
}

private struct SocialButtonStyle: ButtonStyle {
    let isDark: Bool
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let isPressed = configuration.isPressed
        let fill = isDark ? (isPressed ? Color(hex: 0x1F2937) : Theme.textPrimary) : (isPressed ? Theme.page : Theme.surface)
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(isDark ? .white : Theme.textBody)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(fill, in: .rect(cornerRadius: 10, style: .continuous))
            .overlay { if !isDark { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(hex: 0xD1D5DB)) } }
            .opacity(isEnabled ? 1 : 0.5)
    }
}
