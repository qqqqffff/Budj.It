//
//  AppModel.swift
//  Budj.It
//

import Foundation
import Observation

/// Who is signed in, and the data more than one screen shows.
@MainActor @Observable
final class AppModel {
    enum SignedOutReason { case fresh, ended, byChoice }

    private(set) var token: String?
    private(set) var signedOutReason = SignedOutReason.fresh
    private(set) var viewer: Viewer?
    private(set) var overview: Overview?
    private(set) var overviewError: APIError?
    private(set) var connections: [BankConnection]?
    private(set) var connectionsError: APIError?

    @ObservationIgnored private var overviewLoadedAt = Date.distantPast
    @ObservationIgnored private var overviewDay = ""

    init(token: String? = SessionToken.load()) {
        self.token = token
    }

    #if DEBUG
    /// For previews.
    init(overview: Overview) {
        token = "preview"
        self.overview = overview
        overviewLoadedAt = .distantFuture
        overviewDay = Format.today()
    }
    #endif

    // MARK: Session

    func signIn(token: String) {
        SessionToken.save(token)
        clear()
        self.token = token
    }

    func signOut() async {
        guard let token else { return }
        // Best effort, as on the website: this device forgets the session either way.
        end(.byChoice)
        _ = try? await APIClient(token: token).send("POST", "auth/logout")
    }

    private func end(_ reason: SignedOutReason) {
        SessionToken.delete()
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

    /// Runs a request as the signed-in user; a 401 ends the session.
    func request<T>(_ call: (APIClient) async throws -> T) async throws -> T {
        guard let token else { throw CancellationError() }
        do {
            let result = try await call(APIClient(token: token))
            // Signed out, or in as someone else, while this was on its way.
            guard token == self.token else { throw CancellationError() }
            return result
        } catch let error as APIError {
            guard token == self.token else { throw CancellationError() }
            if error.status == 401 {
                end(.ended)
                throw CancellationError()
            }
            throw error
        }
    }

    // MARK: Shared data

    func loadViewer() async {
        guard viewer == nil else { return }
        viewer = try? await request { try await $0.get("auth/me") }
    }

    /// Reuses data younger than a minute, like the website, unless forced.
    func loadOverview(force: Bool = false) async {
        let day = Format.today()
        if !force, overview != nil, day == overviewDay, Date.now.timeIntervalSince(overviewLoadedAt) < 60 { return }
        do {
            overview = try await request { try await $0.get("overview", query: ["today": day]) }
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
            if !Task.isCancelled { await loadOverview(force: true) }
        }
    }

    func loadConnections() async {
        struct Reply: Decodable { let connections: [BankConnection] }
        do {
            let reply: Reply = try await request { try await $0.get("connections") }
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
            if !Task.isCancelled { await loadConnections() }
        }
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
