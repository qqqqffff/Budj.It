//
//  ProfilePage.swift
//  Budj.It
//

import SwiftUI

/// Who is signed in, and how signing in is protected.
struct ProfilePage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var factors: Factors?
    @State private var error: APIError?
    @State private var isAdding = false
    /// The password or the emailed code, as `method` says.
    @State private var secret = ""
    @State private var method = ConfirmMethod.code
    @State private var nextCodeAt: Date?
    @State private var isBusy = false
    @State private var newCodes: [String] = []

    var body: some View {
        NavigationStack {
            Page {
                CardSection(title: "Account") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 8) {
                            Text(model.viewer?.username ?? "").fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                            if model.viewer?.isAdmin == true { AdminBadge() } else if model.viewer?.isPremium == true { Badge(text: "Premium") }
                        }
                        Link("Manage in Apollo SFS", destination: PlatformApp.accountURL).linkStyle()
                    }
                    .padding(20)
                }
                if let error, !isAdding { ErrorNote(error: error) }
                if let choices = model.viewer?.environments, !choices.isEmpty { EnvironmentSwitch(choices: choices) }
                CardSection(title: "Multi-factor sign-in") {
                    Badge(text: "Required", icon: "lock.shield", tone: .warning)
                } content: {
                    if let factors { options(factors) } else if error == nil { PageSkeleton().padding(20) }
                }
                if !newCodes.isEmpty {
                    CardSection(title: "Your recovery codes") {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Save these now. They are not shown again.")
                            ForEach(newCodes, id: \.self) { Text($0).monospaced().foregroundStyle(Theme.textPrimary) }
                            ShareLink("Save or share", item: newCodes.joined(separator: "\n")).linkStyle()
                        }
                        .textSelection(.enabled)
                        .padding(20)
                    }
                }
            }
            .navigationTitle("Profile")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(isPresented: $isAdding, onDismiss: { secret = "" }) { confirmation }
        }
        .task { await load() }
    }

    @ViewBuilder private func options(_ factors: Factors) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            FactorRow(
                icon: "faceid", title: "Face ID or Touch ID",
                detail: factors.passkeys.isEmpty ? "Not set up" : factors.passkeys.map { "\($0.name), added \(Format.day(String($0.createdAt.prefix(10))))" }.joined(separator: "\n"),
                isOn: !factors.passkeys.isEmpty
            )
            RowDivider()
            FactorRow(icon: "123.rectangle", title: "Authenticator app",
                      detail: factors.totpAddedAt.map { "Added \(Format.day(String($0.prefix(10))))" } ?? "Not set up. An extra way in if you lose this device.",
                      isOn: factors.totpAddedAt != nil)
            RowDivider()
            FactorRow(icon: "key", title: "Recovery codes", detail: "\(factors.recoveryCodes) left", isOn: factors.recoveryCodes > 0)
            RowDivider()
            FactorRow(icon: "message", title: "Codes by text message", detail: "Coming in a future version", isOn: nil)
            RowDivider()
            VStack(alignment: .leading, spacing: 12) {
                Button(isBusy ? "Adding…" : "Add \(AppLock.biometryName) on this device") { Task { await ask() } }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(isBusy)
                Link("Add or remove other options in Apollo SFS", destination: PlatformApp.accountURL.appending(queryItems: [.init(name: "section", value: "mfa")])).linkStyle()
            }
            .padding(20)
        }
    }

    private func load() async {
        await model.loadViewer()
        do {
            factors = try await model.apollo.factors()
        } catch let failure as APIError {
            error = failure
        } catch {}
    }

    private var confirmation: some View {
        NavigationStack {
            Page {
                VStack(alignment: .leading, spacing: 18) {
                    Text("Apollo SFS asks for this before changing how you sign in.")
                    if let error { ErrorNote(error: error) }
                    ConfirmFields(method: method, choices: factors?.confirmMethods ?? [], nextCodeAt: nextCodeAt, isBusy: isBusy, secret: $secret) {
                        await sendCode()
                    } choose: { choice in
                        method = choice
                        error = nil
                        if choice == .code, nextCodeAt == nil { await sendCode() }
                    }
                    Button(isBusy ? "Checking…" : "Continue") { Task { await add() } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(isBusy || secret.isEmpty)
                }
                .font(.subheadline)
                .foregroundStyle(Theme.textBody)
                .padding(20)
                .card()
            }
            .navigationTitle("Confirm it’s you")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { isAdding = false } } }
        }
    }

    private func ask() async {
        guard let usual = factors?.confirmMethods.first else { return }
        method = usual
        error = nil
        isAdding = true
        if usual == .code { await sendCode() }
    }

    private func sendCode() async {
        await run { nextCodeAt = try await model.apollo.sendConfirmationCode() }
    }

    private func add() async {
        await run {
            newCodes = try await model.apollo.addPasskey(secret: secret, method: method)
            isAdding = false
            await load()
        }
    }

    private func run(_ work: () async throws -> Void) async {
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            try await work()
        } catch let failure as APIError {
            error = failure
        } catch PasskeyError.cancelled {
        } catch {
            self.error = APIError(status: 0, message: error.localizedDescription)
        }
    }
}

/// For admins: which of Plaid's environments this session uses.
private struct EnvironmentSwitch: View {
    let choices: [PlaidEnvironment]
    @Environment(AppModel.self) private var model
    @State private var isBusy = false
    @State private var error: APIError?

    var body: some View {
        CardSection(title: "Plaid environment") {
            Badge(text: "Admin")
        } content: {
            VStack(alignment: .leading, spacing: 12) {
                if let error { ErrorNote(error: error) }
                Picker("Plaid environment", selection: Binding { model.viewer?.plaidEnv ?? .sandbox } set: { choice in Task { await change(to: choice) } }) {
                    ForEach(choices) { Text($0.name).tag($0) }
                }
                .pickerStyle(.segmented)
                .disabled(isBusy)
                Text(model.isSandbox ? "Plaid’s test banks. No real accounts." : "Real banks and real balances.").fontWeight(.medium)
                Text("Switches this session only, until you sign out. Each environment has its own banks, budgets and goals.")
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
            }
            .padding(20)
        }
    }

    private func change(to environment: PlaidEnvironment) async {
        guard environment != model.viewer?.plaidEnv else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            try await model.switchEnvironment(to: environment)
        } catch let failure as APIError {
            error = failure
        } catch {}
    }
}

private struct FactorRow: View {
    let icon: String
    let title: String
    let detail: String
    /// Nil for an option that doesn't exist yet.
    let isOn: Bool?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).frame(width: 24).foregroundStyle(Theme.textSecondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                Text(detail).font(.caption).foregroundStyle(Theme.textSecondary)
            }
            Spacer(minLength: 8)
            switch isOn {
            case true?: Badge(text: "On", icon: "checkmark", tone: .success)
            case false?: Badge(text: "Off")
            case nil: Badge(text: "Planned")
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
        .accessibilityElement(children: .combine)
    }
}
