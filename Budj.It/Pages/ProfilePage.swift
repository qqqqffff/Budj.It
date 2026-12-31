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
    @State private var password = ""
    @State private var isBusy = false
    @State private var newCodes: [String] = []

    var body: some View {
        NavigationStack {
            Page {
                CardSection(title: "Account") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 8) {
                            Text(model.viewer?.username ?? "").fontWeight(.medium).foregroundStyle(Theme.textPrimary)
                            if model.viewer?.isAdmin == true { Badge(text: "Admin") } else if model.viewer?.isPremium == true { Badge(text: "Premium") }
                        }
                        Link("Manage in Apollo SFS", destination: PlatformApp.accountURL).linkStyle()
                    }
                    .padding(20)
                }
                if let error { ErrorNote(error: error) }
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
            .alert("Confirm your password", isPresented: $isAdding) {
                SecureField("Password", text: $password).textContentType(.password)
                Button("Cancel", role: .cancel) { password = "" }
                Button("Continue") { Task { await add() } }
            } message: {
                Text("Apollo SFS asks for it before changing how you sign in.")
            }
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
                Button(isBusy ? "Adding…" : "Add \(AppLock.biometryName) on this device") { isAdding = true }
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

    private func add() async {
        let secret = password
        password = ""
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            newCodes = try await model.apollo.addPasskey(password: secret)
            await load()
        } catch let failure as APIError {
            error = failure
        } catch PasskeyError.cancelled {
        } catch {
            self.error = APIError(status: 0, message: error.localizedDescription)
        }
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
