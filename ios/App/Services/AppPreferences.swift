import Foundation
import LinkshelfCore
import Observation

@MainActor
@Observable
final class AppPreferences {
    enum Keys {
        static let hiddenResurfaceDay = "linkshelf.hiddenResurfaceDay."
        static let itemOrder = "linkshelf.itemOrder"
        static let hapticsEnabled = "linkshelf.hapticsEnabled"
        static let demoModeEnabled = "linkshelf.demoModeEnabled"
        static let developerMenuUnlocked = "linkshelf.developerMenuUnlocked"
        static let customServerURL = "linkshelf.customServerURL"
        static let useCustomServer = "linkshelf.useCustomServer"
    }

    private let defaults: UserDefaults

    var hiddenResurfaceDay: String? {
        get { defaults.string(forKey: Keys.hiddenResurfaceDay + serverEnvironment.baseURL.absoluteString) }
        set { defaults.set(newValue, forKey: Keys.hiddenResurfaceDay + serverEnvironment.baseURL.absoluteString) }
    }

    var itemOrder: ItemOrder {
        didSet { defaults.set(itemOrder.rawValue, forKey: Keys.itemOrder) }
    }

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
        self.itemOrder = ItemOrder(rawValue: defaults.string(forKey: Keys.itemOrder) ?? "") ?? .newest
        if defaults.object(forKey: Keys.hapticsEnabled) == nil {
            self.hapticsEnabled = true
        } else {
            self.hapticsEnabled = defaults.bool(forKey: Keys.hapticsEnabled)
        }

        self.demoModeEnabled = defaults.bool(forKey: Keys.demoModeEnabled)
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
