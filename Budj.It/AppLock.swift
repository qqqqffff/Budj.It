//
//  AppLock.swift
//  Budj.It
//

import LocalAuthentication
import SwiftUI

/// Optional Face ID, Touch ID or passcode check each time the app is opened.
@MainActor @Observable
final class AppLock {
    private static let key = "requireUnlock"

    private(set) var isEnabled: Bool
    private(set) var isLocked: Bool
    @ObservationIgnored private var isAsking = false

    init() {
        let enabled = UserDefaults.standard.bool(forKey: Self.key)
        isEnabled = enabled
        isLocked = enabled
    }

    /// Changing it either way takes the same check, so a borrowed phone can't turn it off.
    func setEnabled(_ enabled: Bool) async {
        guard enabled != isEnabled, await authenticate("Change how Budj.It is locked") else { return }
        isEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: Self.key)
    }

    func lock() {
        if isEnabled { isLocked = true }
    }

    func unlock() async {
        guard isLocked, await authenticate("Unlock Budj.It") else { return }
        isLocked = false
    }

    /// Signing out leaves nothing to protect.
    func release() { isLocked = false }

    private func authenticate(_ reason: String) async -> Bool {
        guard !isAsking else { return false }
        isAsking = true
        defer { isAsking = false }
        return (try? await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }
}

struct LockScreen: View {
    @Environment(AppLock.self) private var lock
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 20) {
            BudjitIcon(size: 56)
            Text("Budj.It is locked").font(.title3.bold()).foregroundStyle(Theme.textPrimary)
            Button("Unlock") { Task { await lock.unlock() } }.buttonStyle(PrimaryButtonStyle())
            Button("Sign out") { Task { await model.signOut() } }.font(.subheadline)
        }
        .frame(maxWidth: 260)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.page)
    }
}

/// Hides balances in the app switcher.
struct PrivacyCover: View {
    var body: some View {
        BudjitIcon(size: 56)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.page)
    }
}
