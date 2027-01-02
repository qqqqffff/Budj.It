//
//  AppLock.swift
//  Budj.It
//

import LocalAuthentication
import SwiftUI

/// Asks for Face ID, Touch ID or the passcode each time the app is opened. Always
/// on while someone is signed in: the app shows bank data.
@MainActor @Observable
final class AppLock {
    private(set) var isLocked: Bool
    /// False on a device without a passcode, which can't protect anything.
    private(set) var canUnlock = true
    /// Whether there is a session to protect.
    @ObservationIgnored var isArmed: Bool
    @ObservationIgnored private var isAsking = false

    init(isArmed: Bool = SessionToken.load() != nil) {
        self.isArmed = isArmed
        isLocked = isArmed
    }

    func lock() {
        if isArmed { isLocked = true }
    }

    func unlock() async {
        guard isLocked, !isAsking else { return }
        isAsking = true
        defer { isAsking = false }
        let context = LAContext()
        canUnlock = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        if (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Budj.It")) == true { isLocked = false }
    }

    /// Signing out leaves nothing to protect.
    func release() {
        isArmed = false
        isLocked = false
    }

    /// What this device calls its sensor.
    static let biometryName: String = {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) // fills in the type
        return context.biometryType == .touchID ? "Touch ID" : "Face ID"
    }()

    /// Its SF Symbol.
    static var biometryIcon: String { biometryName == "Touch ID" ? "touchid" : "faceid" }
}

struct LockScreen: View {
    @Environment(AppLock.self) private var lock
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 20) {
            BudjitIcon(size: 56)
            Text("Budj.It is locked").font(.title3.bold()).foregroundStyle(Theme.textPrimary)
            if !lock.canUnlock {
                Text("Set a passcode in this device’s settings. Budj.It needs it to protect your bank data.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textBody)
                    .multilineTextAlignment(.center)
            }
            Button("Unlock") { Task { await lock.unlock() } }.buttonStyle(PrimaryButtonStyle())
            Button("Sign out") { Task { await model.signOut() } }.font(.subheadline).linkStyle()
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
