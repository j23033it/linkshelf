import LinkshelfCore
import SwiftUI

@main
struct LinkshelfApp: App {
    @State private var session: SessionStore

    init() {
        let args = ProcessInfo.processInfo.arguments
        let forceDemo = args.contains("-demo-mode")
        if args.contains("-reset-auth") {
            KeychainStore.deleteToken()
            SharedSessionStore.clear()
            UserDefaults.standard.set(false, forKey: AppPreferences.Keys.demoModeEnabled)
        }
        let preferences = AppPreferences()
        _session = State(initialValue: SessionStore(preferences: preferences, forceDemoMode: forceDemo))
    }

    var body: some Scene {
        WindowGroup {
            RootTabView(session: session)
        }
    }
}
