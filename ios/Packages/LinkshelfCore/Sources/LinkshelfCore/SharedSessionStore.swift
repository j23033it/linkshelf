import Foundation

public struct SharedSessionCredentials: Codable, Equatable, Sendable {
    public let token: String
    public let baseURL: String
    public let hapticsEnabled: Bool
    public let updatedAtMs: Int64

    public init(token: String, baseURL: String, hapticsEnabled: Bool, updatedAtMs: Int64) {
        self.token = token
        self.baseURL = baseURL
        self.hapticsEnabled = hapticsEnabled
        self.updatedAtMs = updatedAtMs
    }
}

public enum SharedSessionStore {
    private static let credentialsFileName = "linkshelf-shared-session.json"
    private static let lastSavedAtFileName = "linkshelf-last-share-saved.txt"

    public static func resolveAppGroupIdentifier(
        bundleInfo: [String: Any]?,
        hostBundleInfo: [String: Any]? = nil
    ) -> String {
        if let groups = bundleInfo?["ALTAppGroups"] as? [String],
           let first = groups.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            return first
        }
        if let groups = hostBundleInfo?["ALTAppGroups"] as? [String],
           let first = groups.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            return first
        }
        return LinkshelfConfig.appGroupIdentifier
    }

    public static func currentGroupIdentifier(bundle: Bundle = .main) -> String {
        var hostInfo: [String: Any]?
        if bundle.bundleURL.pathExtension == "appex" {
            let hostBundleURL = bundle.bundleURL
                .deletingLastPathComponent()
                .deletingLastPathComponent()
            hostInfo = Bundle(url: hostBundleURL)?.infoDictionary
        }
        return resolveAppGroupIdentifier(bundleInfo: bundle.infoDictionary, hostBundleInfo: hostInfo)
    }

    public static func containerURL(bundle: Bundle = .main) -> URL? {
        let groupID = currentGroupIdentifier(bundle: bundle)
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID)
    }

    public static var isContainerAvailable: Bool {
        containerURL() != nil
    }

    @discardableResult
    public static func save(
        _ credentials: SharedSessionCredentials,
        in directory: URL? = containerURL()
    ) -> Bool {
        guard let directory else { return false }
        let fileURL = directory.appendingPathComponent(credentialsFileName, isDirectory: false)
        do {
            let data = try JSONEncoder().encode(credentials)
            #if os(iOS)
            try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: fileURL, options: [.atomic])
            #endif
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutableURL = fileURL
            try? mutableURL.setResourceValues(values)
            return true
        } catch {
            return false
        }
    }

    public static func load(from directory: URL? = containerURL()) -> SharedSessionCredentials? {
        guard let directory else { return nil }
        let fileURL = directory.appendingPathComponent(credentialsFileName, isDirectory: false)
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode(SharedSessionCredentials.self, from: data),
              !decoded.token.isEmpty else {
            return nil
        }
        return decoded
    }

    public static func clear(in directory: URL? = containerURL()) {
        guard let directory else { return }
        let fileURL = directory.appendingPathComponent(credentialsFileName, isDirectory: false)
        try? FileManager.default.removeItem(at: fileURL)
    }

    public static func markShareSaved(
        at timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        in directory: URL? = containerURL()
    ) {
        guard let directory else { return }
        let fileURL = directory.appendingPathComponent(lastSavedAtFileName, isDirectory: false)
        try? String(timestampMs).write(to: fileURL, atomically: true, encoding: .utf8)
    }

    public static func consumeShareSavedTimestamp(in directory: URL? = containerURL()) -> Int64? {
        guard let directory else { return nil }
        let fileURL = directory.appendingPathComponent(lastSavedAtFileName, isDirectory: false)
        guard let raw = try? String(contentsOf: fileURL, encoding: .utf8),
              let timestamp = Int64(raw.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return nil
        }
        try? FileManager.default.removeItem(at: fileURL)
        return timestamp
    }
}
