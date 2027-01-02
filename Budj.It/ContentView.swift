//
//  ContentView.swift
//  Budj.It
//
//  Created by Apollo Rowe on 7/13/25.
//

import SwiftUI

struct ContentView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppLock.self) private var lock
    @Environment(\.scenePhase) private var scenePhase
    /// Whether the app was unlocked since it started. Until then nothing is even
    /// loaded; later locks cover the screens, which keep their place.
    @State private var hasOpened = false

    var body: some View {
        Group {
            if model.token == nil {
                AccountFlow(model: model)
            } else if lock.isLocked && !hasOpened {
                LockScreen()
            } else {
                MainTabs()
                    .id(model.environmentChanges)
                    .onAppear { hasOpened = true }
                    .accessibilityHidden(lock.isLocked)
                    .overlay {
                        if lock.isLocked {
                            LockScreen()
                        } else if scenePhase != .active {
                            PrivacyCover()
                        }
                    }
            }
        }
        // The platform has no dark mode yet (app_design_guidelines.md §2).
        .preferredColorScheme(.light)
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .background: lock.lock()
            case .active where model.token != nil:
                Task {
                    await lock.unlock()
                    guard !lock.isLocked else { return }
                    await model.recordVisit()
                    await model.loadOverview()
                }
            default: break
            }
        }
        .onChange(of: model.token) { old, token in
            if token == nil {
                hasOpened = false
                lock.release()
            } else {
                lock.isArmed = true
            }
            // Signing in is a visit too; a renewed session isn't.
            if old == nil, token != nil { Task { await model.recordVisit() } }
        }
    }
}

private struct MainTabs: View {
    enum Section { case overview, accounts, banks }

    @Environment(AppModel.self) private var model
    @State private var section = Section.overview

    var body: some View {
        TabView(selection: $section) {
            Tab("Overview", systemImage: "chart.pie", value: .overview) {
                OverviewPage { section = .banks }
            }
            Tab("Accounts", systemImage: "list.bullet.rectangle", value: .accounts) {
                AccountsPage { section = .banks }
            }
            Tab("Banks", systemImage: "building.columns", value: .banks) {
                BanksPage()
            }
        }
        .task { await model.loadViewer() }
    }
}

#if DEBUG
#Preview {
    ContentView()
        .environment(AppModel(overview: .sample))
        .environment(AppLock())
}
#endif
