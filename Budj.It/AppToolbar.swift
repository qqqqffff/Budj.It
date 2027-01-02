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
    @State private var isShowingProfile = false
    /// iPhone Duo's bar at the side, which has no room for words next to a symbol.
    @State private var isVertical = false
    @Environment(\.openURL) private var openURL

    func body(content: Content) -> some View {
        content.toolbar {
            if isAdmin, isVertical {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Admin", systemImage: "checkmark.shield.fill") { isShowingProfile = true }.tint(AdminBadge.color)
                }
            }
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
                Menu {
                    Section(title) {
                        Button("Profile and security", systemImage: "person.badge.shield.checkmark") { isShowingProfile = true }
                    }
                    Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right") { Task { await model.signOut() } }
                } label: {
                    if isAdmin, !isVertical {
                        HStack(spacing: 6) {
                            Image(systemName: "person.crop.circle")
                            AdminBadge()
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("Account, admin")
                    } else {
                        Label("Account", systemImage: "person.crop.circle")
                    }
                }
            }
        }
        .modifier(VerticalBarReader(isVertical: $isVertical))
        .sheet(isPresented: $isShowingProfile) { ProfilePage() }
    }

    private var isAdmin: Bool { model.viewer?.isAdmin == true }

    private var title: String {
        guard let viewer = model.viewer else { return "Account" }
        return viewer.username + (viewer.isAdmin ? " · Admin" : viewer.isPremium ? " · Premium" : "")
    }
}

/// Apollo SFS's navbar badge, in its colors (web/src/components/Navbar.tsx).
struct AdminBadge: View {
    static let color = Color(hex: 0x7E22CE)

    var body: some View {
        Text("Admin")
            .font(.caption2.weight(.medium))
            .foregroundStyle(Self.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Color(hex: 0xF3E8FF), in: .capsule)
            .fixedSize()
    }
}

private struct VerticalBarReader: ViewModifier {
    @Binding var isVertical: Bool

    func body(content: Content) -> some View {
        if #available(iOS 27.1, *) { content.modifier(EdgeReader(isVertical: $isVertical)) } else { content }
    }

    @available(iOS 27.1, *)
    private struct EdgeReader: ViewModifier {
        @Environment(\.toolbarVerticalEdge) private var edge
        @Binding var isVertical: Bool

        func body(content: Content) -> some View {
            content.onChange(of: edge != nil, initial: true) { isVertical = $1 }
        }
    }
}

#if DEBUG
#Preview("Admin") {
    let viewer = Viewer(username: "apollo", isAdmin: true, isPremium: true, plaidEnv: .sandbox, environments: [.sandbox, .production])
    OverviewPage {}
        .environment(AppModel(overview: .sample, viewer: viewer))
}
#endif
