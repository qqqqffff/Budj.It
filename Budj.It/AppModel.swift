//
//  AppModel.swift
//  Budj.It
//

import Foundation
import Observation

/// Who is signed in, and the data more than one screen shows.
@MainActor @Observable
final class AppModel {
    enum SignedOutReason: Equatable { case fresh, ended, byChoice, refused(String) }

    /// The Apollo SFS session behind Budj.It's.
    let apollo = ApolloSession()

    private(set) var token: String?
    private(set) var signedOutReason = SignedOutReason.fresh
    private(set) var viewer: Viewer?
    private(set) var options: SignInOptions?
    /// Banks are Plaid's test ones, so nothing shown is a real account.
    var isSandbox: Bool { (viewer?.plaidEnv ?? options?.plaidEnv) == .sandbox }
    private(set) var overview: Overview?
    private(set) var overviewError: APIError?
    private(set) var connections: [BankConnection]?
    private(set) var connectionsError: APIError?

    @ObservationIgnored private var overviewLoadedAt = Date.distantPast
    @ObservationIgnored private var overviewDay = ""
    /// Changes whenever someone signs in or out, but not when a session is renewed.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var renewal: Task<Renewal, Never>?

    init(token: String? = SessionToken.load()) {
        self.token = token
    }

    #if DEBUG
    /// For previews.
    init(overview: Overview, plaidEnv: PlaidEnvironment? = .sandbox) {
        token = "preview"
        options = SignInOptions(plaidEnv: plaidEnv)
        self.overview = overview
        overviewLoadedAt = .distantFuture
        overviewDay = Format.today()
    }
    #endif

    // MARK: Session

    func signIn(token: String) {
        SessionToken.save(token)
        clear()
        generation += 1
        self.token = token
    }

    func signOut() async {
        guard let token else { return }
        // Best effort, as on the website: this device forgets the session either way.
        end(.byChoice)
        _ = try? await APIClient(token: token).send("POST", "auth/logout")
        await apollo.signOut()
    }

    private func end(_ reason: SignedOutReason) {
        SessionToken.delete()
        generation += 1
        token = nil
        signedOutReason = reason
        clear()
    }

    private func clear() {
        viewer = nil
        overview = nil
        overviewError = nil
        connections = nil
        connectionsError = nil
        overviewLoadedAt = .distantPast
    }

    /// Runs a request as the signed-in user. Budj.It's sessions are short, so one
    /// that has ended is replaced through Apollo before the user notices.
    func request<T>(background: Bool = false, _ call: (APIClient) async throws -> T) async throws -> T {
        guard let token else { throw CancellationError() }
        let started = generation
        do {
            do {
                let result = try await call(APIClient(token: token, isBackground: background))
                // Signed out, or in as someone else, while this was on its way.
                guard started == generation else { throw CancellationError() }
                return result
            } catch let error as APIError where error.status == 401 || error.code == "mfa_sign_in_required" {
                guard started == generation else { throw CancellationError() }
                if token == self.token { try await renew() }
                guard started == generation, let renewed = self.token else { throw CancellationError() }
                return try await call(APIClient(token: renewed, isBackground: background))
            }
        } catch let error as APIError {
            guard started == generation else { throw CancellationError() }
            if error.status == 401 || error.code?.hasPrefix("mfa_") == true {
                end(.ended)
                throw CancellationError()
            }
            throw error
        }
    }

    private enum Renewal { case renewed(String), over(SignedOutReason), failed(APIError) }

    /// Gets a new Budj.It session, once for everyone who is waiting for it.
    private func renew() async throws {
        let started = generation
        let task = renewal ?? Task { await Self.renewed(apollo) }
        renewal = task
        let result = await task.value
        renewal = nil
        guard started == generation else { throw CancellationError() }
        switch result {
        case .renewed(let new):
            SessionToken.save(new)
            token = new
        case .over(let reason):
            await apollo.forget()
            guard started == generation else { throw CancellationError() }
            end(reason)
            throw CancellationError()
        case .failed(let error):
            throw error
        }
    }

    private static func renewed(_ apollo: ApolloSession) async -> Renewal {
        do {
            do {
                return .renewed(try await Handoff.run(apollo))
            } catch Handoff.Refusal.mfa {
                // The last Face ID check is more than 12 hours old.
                try await apollo.confirmWithPasskey()
                return .renewed(try await Handoff.run(apollo))
            }
        } catch let error as APIError {
            if let code = error.code, ["banned", "suspended"].contains(code) { return .over(.refused(error.message)) }
            // Anything Apollo refuses ends here; losing the connection doesn't.
            return error.status == 401 || error.status == 403 ? .over(.ended) : .failed(error)
        } catch Handoff.Refusal.unavailable {
            return .failed(APIError(status: 503, message: "Sign-in is temporarily unavailable. Please try again in a few minutes."))
        } catch {
            return .over(.ended)
        }
    }

    // MARK: Shared data

    /// For the sign-in page. Without an answer it simply shows no badge.
    func loadOptions() async {
        guard options == nil else { return }
        options = try? await APIClient(token: "").get("auth/options")
    }

    func loadViewer() async {
        guard viewer == nil else { return }
        viewer = try? await request { try await $0.get("auth/me") }
    }

    /// Tells the server the app was opened. That is what lets it fetch from the
    /// user's banks, at most once a day.
    func recordVisit() async {
        _ = try? await request { try await $0.send("POST", "visits") }
    }

    /// Reuses data younger than a minute, like the website, unless forced.
    func loadOverview(force: Bool = false, background: Bool = false) async {
        let day = Format.today()
        if !force, overview != nil, day == overviewDay, Date.now.timeIntervalSince(overviewLoadedAt) < 60 { return }
        do {
            overview = try await request(background: background) { try await $0.get("overview", query: ["today": day]) }
            overviewError = nil
            overviewLoadedAt = .now
            overviewDay = day
        } catch let error as APIError {
            overviewError = error
        } catch {}
    }

    /// Loads the overview, then checks back while a new bank's first data arrives.
    func followOverview() async {
        await loadOverview()
        while !Task.isCancelled, overview?.connections.contains(where: \.isLoading) == true {
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { await loadOverview(force: true, background: true) }
        }
    }

    func loadConnections(background: Bool = false) async {
        struct Reply: Decodable { let connections: [BankConnection] }
        do {
            let reply: Reply = try await request(background: background) { try await $0.get("connections") }
            connections = reply.connections
            connectionsError = nil
        } catch let error as APIError {
            connectionsError = error
        } catch {}
    }

    func followConnections() async {
        await loadConnections()
        while !Task.isCancelled, connections?.contains(where: \.isLoading) == true {
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { await loadConnections(background: true) }
        }
    }

    func acceptTerms(_ terms: TermsDocument) async throws {
        _ = try await request { try await $0.send("POST", "terms/acceptance", body: ["version": terms.version]) }
    }

    func linkToken(for link: LinkRequest) async throws -> String {
        struct Reply: Decodable { let linkToken: String }
        let reply: Reply = try await request { try await $0.post("connections/link-token", body: link.body) }
        return reply.linkToken
    }

    /// Hands the server what Plaid Link ended with.
    func finishLink(_ link: LinkRequest, publicToken: String) async throws {
        _ = try await request { client in
            if let id = link.connectionId {
                // Repairing keeps the same access token, so there is nothing to exchange.
                try await client.send("POST", "connections/\(id)/reconnected")
            } else {
                try await client.send("POST", "connections", body: ["public_token": publicToken])
            }
        }
    }

    func removeConnection(_ id: String) async throws {
        _ = try await request { try await $0.send("DELETE", "connections/\(id)") }
        connections?.removeAll { $0.id == id }
        await loadOverview(force: true)
    }
}
