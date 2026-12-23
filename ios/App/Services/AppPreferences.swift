import Foundation
import LinkshelfCore
import Observation

@MainActor
@Observable
final class AppPreferences {
    enum Keys {
        static let hapticsEnabled = "linkshelf.hapticsEnabled"
        static let demoModeEnabled = "linkshelf.demoModeEnabled"
        static let developerMenuUnlocked = "linkshelf.developerMenuUnlocked"
        static let customServerURL = "linkshelf.customServerURL"
        static let useCustomServer = "linkshelf.useCustomServer"
    }

    private let defaults: UserDefaults

    var hapticsEnabled: Bool {
        didSet { defaults.set(hapticsEnabled, forKey: Keys.hapticsEnabled) }
    }

    var demoModeEnabled: Bool {
        didSet { defaults.set(demoModeEnabled, forKey: Keys.demoModeEnabled) }
    }

    var developerMenuUnlocked: Bool {
        didSet { defaults.set(developerMenuUnlocked, forKey: Keys.developerMenuUnlocked) }
    }

    var useCustomServer: Bool {
        didSet { defaults.set(useCustomServer, forKey: Keys.useCustomServer) }
    }

    var customServerURLString: String {
        didSet { defaults.set(customServerURLString, forKey: Keys.customServerURL) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if defaults.object(forKey: Keys.hapticsEnabled) == nil {
            self.hapticsEnabled = true
        } else {
            self.hapticsEnabled = defaults.bool(forKey: Keys.hapticsEnabled)
        }

        if defaults.object(forKey: Keys.demoModeEnabled) == nil {
            // Phase 0 defaults to demo data so real-device test play works immediately.
            self.demoModeEnabled = true
        } else {
            self.demoModeEnabled = defaults.bool(forKey: Keys.demoModeEnabled)
        }

        self.developerMenuUnlocked = defaults.bool(forKey: Keys.developerMenuUnlocked)
        self.useCustomServer = defaults.bool(forKey: Keys.useCustomServer)
        self.customServerURLString = defaults.string(forKey: Keys.customServerURL) ?? "http://localhost:5173"
    }

    var serverEnvironment: ServerEnvironment {
        if useCustomServer, let url = LinkshelfConfig.validateBaseURL(customServerURLString) {
            return .custom(url)
        }
        return .production
    }

    var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
    }

    var buildNumber: String {
        Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
    }

    var bundleIdentifier: String {
        Bundle.main.bundleIdentifier ?? LinkshelfConfig.bundleIdentifier
    }
}
