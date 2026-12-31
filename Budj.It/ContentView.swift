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

    var body: some View {
        Group {
            if model.token == nil {
                SignInPage()
            } else {
                MainTabs()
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
                    await model.loadOverview()
                }
            default: break
            }
        }
        .onChange(of: model.token) { _, token in
            if token == nil { lock.release() }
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
