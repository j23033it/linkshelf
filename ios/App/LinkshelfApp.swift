import SwiftUI

@main
struct LinkshelfApp: App {
    @State private var preferences: AppPreferences

    init() {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-demo-mode") {
            UserDefaults.standard.set(true, forKey: AppPreferences.Keys.demoModeEnabled)
        }
        _preferences = State(initialValue: AppPreferences())
    }

    var body: some Scene {
        WindowGroup {
            RootTabView(preferences: preferences)
        }
    }
}
