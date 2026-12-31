//
//  Budj_ItApp.swift
//  Budj.It
//
//  Created by Apollo Rowe on 7/13/25.
//

import SwiftUI

@main
struct Budj_ItApp: App {
    @State private var model = AppModel()
    @State private var lock = AppLock()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(model)
                .environment(lock)
        }
    }
}
