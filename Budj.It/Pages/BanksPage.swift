//
//  BanksPage.swift
//  Budj.It
//

import LinkKit
import SwiftUI

struct BanksPage: View {
    @SwiftUI.Environment(AppModel.self) private var model
    /// Plaid Link while it is on screen.
    @State private var session: PlaidSession?
    /// From asking for a link token until the server has the new connection.
    @State private var isBusy = false
    @State private var linkError: APIError?
    /// Counts finished links, to load what they changed.
    @State private var linked = 0
    /// The link that waits for the terms to be accepted.
    @State private var needsTerms: LinkRequest?
    @State private var removing: BankConnection?
    @State private var removingId: String?
    @State private var removeError: APIError?

    var body: some View {
        NavigationStack {
            Page {
                EnvironmentBadge()
                if let linkError { ErrorNote(error: linkError) }
                if let removeError { ErrorNote(error: removeError) }
                CardSection(title: "Add a connection") {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(LinkRequest.Kind.allCases, id: \.self) { kind in
                            Button { Task { await link(.add(kind)) } } label: { LinkKindLabel(kind: kind) }
                                .buttonStyle(LinkKindButtonStyle())
                        }
                        Text("You sign in through Plaid. Budj.It never sees your bank password and can’t move money.")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                    .disabled(isBusy)
                    .padding(20)
                    RowDivider()
                    CoverageCheck()
                }
                if let connections = model.connections {
                    if let error = model.connectionsError { ErrorNote(error: error) { await model.loadConnections() } }
                    if connections.isEmpty { EmptyNote(text: "Nothing linked yet.") }
                    ForEach(connections) { connection in
                        ConnectionCard(
                            connection: connection,
                            isRemoving: removingId == connection.id,
                            isBusy: isBusy,
                            signIn: { Task { await link(.signIn(connection.id)) } },
                            chooseAccounts: { Task { await link(.chooseAccounts(connection.id)) } },
                            remove: { removing = connection }
                        )
                    }
                } else if let error = model.connectionsError {
                    ErrorNote(error: error) { await model.loadConnections() }
                } else {
                    PageSkeleton()
                }
            }
            .refreshable { await model.loadConnections() }
            .navigationTitle("Banks")
            .appToolbar()
        }
        // Runs again after each link: a new bank's first data takes a while.
        .task(id: linked) { await model.followConnections() }
        .fullScreenCover(item: $session) { session in
            session.handler.makePlaidLinkSheet().ignoresSafeArea()
        }
        .sheet(isPresented: Binding(get: { needsTerms != nil }, set: { if !$0 { needsTerms = nil } })) {
            TermsSheet {
                let request = needsTerms
                needsTerms = nil
                if let request { Task { await link(request) } }
            }
        }
        .alert("Remove \(removing?.institutionName ?? "")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { connection in
            Button("Cancel", role: .cancel) {}
            Button("Remove", role: .destructive) { Task { await remove(connection) } }
        } message: { connection in
            Text("Budj.It stops updating from \(connection.institutionName) and deletes its accounts, balances and transactions here. Nothing changes at the bank, and you can link it again later.")
        }
    }

    /// Runs Plaid Link, the same server steps as web/src/pages/Connections.tsx.
    private func link(_ request: LinkRequest) async {
        guard !isBusy else { return }
        isBusy = true
        linkError = nil
        do {
            let token = try await model.linkToken(for: request)
            var configuration = LinkTokenConfiguration(token: token) { success in
                session = nil
                Task { await finish(request, publicToken: success.publicToken) }
            }
            configuration.onExit = { exit in
                session = nil
                isBusy = false
                // Closing Link is not an error; Plaid words the rest for people.
                if let message = exit.error?.displayMessage, !message.isEmpty {
                    linkError = APIError(status: 0, message: message)
                }
            }
            session = PlaidSession(handler: try Plaid.create(configuration).get())
        } catch {
            isBusy = false
            if error is CancellationError { return }
            if (error as? APIError)?.code == "terms_required" {
                needsTerms = request
                return
            }
            linkError = error as? APIError ?? APIError(status: 0, message: "Plaid could not be opened. Please try again.")
        }
    }

    private func finish(_ request: LinkRequest, publicToken: String) async {
        defer { isBusy = false }
        do {
            try await model.finishLink(request, publicToken: publicToken)
            linked += 1
            await model.loadOverview(force: true)
        } catch let error as APIError {
            linkError = error
        } catch {}
    }

    private func remove(_ connection: BankConnection) async {
        removingId = connection.id
        removeError = nil
        defer { removingId = nil }
        do {
            try await model.removeConnection(connection.id)
        } catch let error as APIError {
            removeError = error
        } catch {}
    }
}

/// Keeps Plaid's handler alive for as long as Link is open.
private struct PlaidSession: Identifiable {
    let id = UUID()
    let handler: Handler
}

private struct LinkKindLabel: View {
    let kind: LinkRequest.Kind

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("+ \(title)").fontWeight(.semibold).foregroundStyle(Theme.textPrimary)
            Text(detail).font(.caption).foregroundStyle(Theme.textSecondary)
        }
        .multilineTextAlignment(.leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Add a \(title.lowercased())")
        .accessibilityHint(detail)
    }

    private var title: String {
        switch kind {
        case .bank: "Bank or card"
        case .loan: "Loan servicer"
        case .brokerage: "Brokerage"
        }
    }

    private var detail: String {
        switch kind {
        case .bank: "Checking, savings, credit cards and loans at a bank"
        case .loan: "Student loans, mortgages and auto loans"
        case .brokerage: "Investment and retirement accounts"
        }
    }
}

private struct LinkKindButtonStyle: ButtonStyle {
    @SwiftUI.Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(configuration.isPressed ? Color(hex: 0xEFF6FF) : Theme.surface, in: .rect(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(configuration.isPressed ? Theme.accent : Theme.border)
            }
            .contentShape(.rect)
            .opacity(isEnabled ? 1 : 0.5)
    }
}

private struct ConnectionCard: View {
    let connection: BankConnection
    let isRemoving: Bool
    /// A link is under way, here or on another card.
    let isBusy: Bool
    let signIn: () -> Void
    let chooseAccounts: () -> Void
    let remove: () -> Void

    private var needsSignIn: Bool { connection.status == .loginRequired || connection.status == .pendingDisconnect || connection.status == .revoked }

    var body: some View {
        CardSection(title: connection.institutionName) {
            switch connection.status {
            case .loginRequired: Badge(text: "Sign-in needed", icon: "exclamationmark.triangle", tone: .danger)
            case .pendingDisconnect: Badge(text: "Expiring soon", icon: "exclamationmark.triangle", tone: .warning)
            case .revoked: Badge(text: "Access ended", icon: "exclamationmark.triangle", tone: .danger)
            case .ok, .error: Text(connection.refreshedAt == nil ? "Loading…" : "Updated \(Format.ago(connection.refreshedAt))")
            }
        } content: {
            VStack(alignment: .leading, spacing: 16) {
                switch connection.status {
                case .loginRequired: Notice(text: "\(connection.institutionName) needs you to sign in again. Until then, Budj.It shows the last saved data.")
                case .pendingDisconnect: Notice(text: "This connection will expire soon. Sign in again to keep it working.")
                case .revoked: Notice(text: "Access was withdrawn at \(connection.institutionName) or Plaid. Its saved data will be erased unless you sign in again.")
                case .error: Notice(text: "The last update failed. Budj.It will try again automatically.")
                case .ok: EmptyView()
                }
                if !connection.notices.isEmpty {
                    Text("Not provided by this institution: \(connection.notices.joined(separator: ", ")).")
                }
                if !connection.accounts.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(connection.accounts) { Badge(text: $0.label) }
                    }
                }
                if needsSignIn { Button("Sign in again", action: signIn).buttonStyle(PrimaryButtonStyle()).disabled(isBusy) }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { actions }
                    VStack(alignment: .leading, spacing: 8) { actions }
                }
            }
            .padding(20)
        }
    }

    @ViewBuilder private var actions: some View {
        Button("Choose accounts", action: chooseAccounts).buttonStyle(SecondaryButtonStyle()).disabled(isBusy)
        Button(isRemoving ? "Removing…" : "Remove", action: remove)
            .buttonStyle(SecondaryButtonStyle(tint: Color(hex: 0xDC2626)))
            .disabled(isRemoving)
    }
}

/// Looks an institution up before linking: not every servicer shares loan details.
private struct CoverageCheck: View {
    @SwiftUI.Environment(AppModel.self) private var model
    @State private var text = ""
    @State private var searched = ""
    @State private var results: [Institution]?
    @State private var error: APIError?
    @State private var isChecking = false

    private var query: String { text.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Check what an institution supports").fontWeight(.medium)
            HStack(spacing: 8) {
                TextField("e.g. MOHELA", text: $text)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { Task { await check() } }
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .overlay { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color(hex: 0xD1D5DB)) }
                Button(isChecking ? "Checking…" : "Check") { Task { await check() } }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(query.count < 2 || isChecking)
            }
            if let error { ErrorNote(error: error) }
            if let results {
                if results.isEmpty { Text("Plaid has no institution matching “\(searched)”.") }
                ForEach(results) { institution in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(institution.name).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                        Text(institution.supports).font(.caption).foregroundStyle(Theme.textSecondary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .padding(20)
    }

    private func check() async {
        struct Reply: Decodable { let institutions: [Institution] }
        let asked = query
        guard asked.count >= 2, !isChecking else { return }
        isChecking = true
        defer { isChecking = false }
        do {
            let reply: Reply = try await model.request { try await $0.get("connections/institutions", query: ["q": asked]) }
            results = reply.institutions
            searched = asked
            error = nil
        } catch let failure as APIError {
            results = nil
            error = failure
        } catch {}
    }
}
