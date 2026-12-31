//
//  SignInPage.swift
//  Budj.It
//

import SwiftUI
import WebKit

/// Sign-in happens on Apollo SFS's own login page (auth_handoff.md), as on the website.
struct SignInPage: View {
    @Environment(AppModel.self) private var model
    @State private var isSigningIn = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 8) {
                    BudjitIcon()
                    Text("Budj.It").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.textPrimary)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.signedOutReason == .byChoice ? "You’re signed out" : "Sign in to Budj.It")
                        .font(.title2.bold())
                        .foregroundStyle(Theme.textPrimary)
                        .accessibilityAddTraits(.isHeader)
                    Text("Budj.It uses your Apollo SFS account.").foregroundStyle(Theme.textSecondary)
                }
                switch model.signedOutReason {
                case .fresh: EmptyView()
                case .ended: Banner(tone: .info) { Text("Your session ended. Sign in again to continue.") }
                case .byChoice: Banner(tone: .info) { Text("You may still be signed in to Apollo SFS. Sign out there to end that session too.") }
                }
                Button("Sign in with Apollo SFS") { isSigningIn = true }.buttonStyle(PrimaryButtonStyle())
            }
            .font(.subheadline)
            .padding(28)
            .frame(maxWidth: 400)
            .card()
            .padding(16)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .background(Theme.page)
        .sheet(isPresented: $isSigningIn) {
            SignInSheet { token in
                isSigningIn = false
                model.signIn(token: token)
            }
        }
    }
}

private struct SignInSheet: View {
    let onToken: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var host = ""
    @State private var failure: String?
    @State private var attempt = 0

    var body: some View {
        NavigationStack {
            Group {
                if let failure {
                    VStack {
                        ErrorNote(error: APIError(status: 0, message: failure)) {
                            self.failure = nil
                            attempt += 1
                        }
                        Spacer()
                    }
                    .padding(16)
                } else {
                    SignInWebView(host: $host, failure: $failure, onToken: onToken)
                        .id(attempt)
                        .ignoresSafeArea(edges: .bottom)
                }
            }
            // A web view has no address bar, so show whose page this is.
            .navigationTitle(host)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
    }
}

/// Runs the website's sign-in and takes over the session it ends with. The web
/// view keeps Apollo's cookies, so signing in again needs no password while
/// that session lasts; Budj.It itself never reads them.
private struct SignInWebView: UIViewRepresentable {
    @Binding var host: String
    @Binding var failure: String?
    let onToken: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let webView = WKWebView()
        webView.navigationDelegate = context.coordinator
        context.coordinator.start(webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.parent = self
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.stop(webView)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKHTTPCookieStoreObserver {
        var parent: SignInWebView
        private var isDone = false

        init(_ parent: SignInWebView) { self.parent = parent }

        func start(_ webView: WKWebView) {
            let store = webView.configuration.websiteDataStore.httpCookieStore
            Task {
                // An old session's cookie would look like a finished sign-in.
                for cookie in await store.allCookies() where Self.isSession(cookie) {
                    await store.deleteCookie(cookie)
                }
                guard !isDone else { return }
                store.add(self)
                webView.load(URLRequest(url: APIClient.baseURL.appending(path: "api/v1/auth/start")))
            }
        }

        func stop(_ webView: WKWebView) {
            isDone = true
            webView.stopLoading()
            webView.configuration.websiteDataStore.httpCookieStore.remove(self)
        }

        static func isSession(_ cookie: HTTPCookie) -> Bool {
            cookie.name == APIClient.cookieName && cookie.domain == APIClient.baseURL.host()
        }

        private func check(_ store: WKHTTPCookieStore) {
            Task {
                guard let cookie = await store.allCookies().first(where: Self.isSession), !isDone else { return }
                isDone = true
                parent.onToken(cookie.value)
            }
        }

        nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
            Task { @MainActor in check(cookieStore) }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            parent.host = webView.url?.host() ?? ""
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            check(webView.configuration.websiteDataStore.httpCookieStore)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            // A redirect replacing a load in progress is not a failure.
            guard !isDone, (error as? URLError)?.code != .cancelled, (error as NSError).domain != "WebKitErrorDomain" else { return }
            parent.failure = "The sign-in page could not be loaded. Check your connection and try again."
        }
    }
}
