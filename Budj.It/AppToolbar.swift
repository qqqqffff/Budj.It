//
//  AppToolbar.swift
//  Budj.It
//
//  The platform navbar's right side (app_design_guidelines.md §6.1 and §9).
//

import SwiftUI

/// The applications sharing an Apollo SFS account. Keep in sync with web/src/config/apps.ts.
struct PlatformApp: Identifiable {
    let id: String
    let name: String
    let url: URL

    static let current = "budjit"
    static let apolloURL = URL(string: "https://apollo-sfs.com")!
    static let accountURL = URL(string: "https://apollo-sfs.com/client/profile")!
    static let all = [
        PlatformApp(id: "apollo-sfs", name: "Apollo SFS", url: apolloURL),
        PlatformApp(id: current, name: "Budj.It", url: URL(string: "https://budjit.apollo-sfs.com")!),
    ]
}

extension View {
    func appToolbar() -> some View { modifier(AppToolbar()) }
}

private struct AppToolbar: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(AppLock.self) private var lock
    @Environment(\.openURL) private var openURL

    func body(content: Content) -> some View {
        content.toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu("Applications", systemImage: "square.grid.2x2") {
                    ForEach(PlatformApp.all) { app in
                        if app.id == PlatformApp.current {
                            Button(app.name, systemImage: "checkmark") {}
                        } else {
                            Button(app.name) { openURL(app.url) }
                        }
                    }
                }
                Menu("Account", systemImage: "person.crop.circle") {
                    Section(title) {
                        Button("Account settings", systemImage: "arrow.up.right") { openURL(PlatformApp.accountURL) }
                        Toggle("Require Face ID or passcode", isOn: Binding(
                            get: { lock.isEnabled },
                            set: { isOn in Task { await lock.setEnabled(isOn) } }
                        ))
                    }
                    Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") { Task { await model.signOut() } }
                }
            }
        }
    }

    private var title: String {
        guard let viewer = model.viewer else { return "Account" }
        return viewer.username + (viewer.isAdmin ? " · Admin" : viewer.isPremium ? " · Premium" : "")
    }
}
