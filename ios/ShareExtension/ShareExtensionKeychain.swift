import Foundation
import LinkshelfCore
import Security

enum ShareExtensionKeychain {
    private static let ingestService = "xyz.0030514.linkshelf.share-ingest"
    private static let ingestAccount = "ingest_token"
    private static let baseURLDefaultsKey = "linkshelf.share.baseURL"

    private static let mainSessionService = "xyz.0030514.linkshelf.session"
    private static let mainSessionAccount = "session_token"

    struct IngestCredentials: Equatable {
        let token: String
        let baseURL: URL
    }

    static func saveIngestCredentials(token: String, baseURL: URL) -> Bool {
        deleteIngestCredentials()
        guard let data = token.data(using: .utf8) else { return false }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: ingestService,
            kSecAttrAccount as String: ingestAccount,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data,
        ]
        guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else {
            return false
        }
        UserDefaults.standard.set(baseURL.absoluteString, forKey: baseURLDefaultsKey)
        return true
    }

    static func loadIngestCredentials() -> IngestCredentials? {
        guard let token = loadGenericPassword(service: ingestService, account: ingestAccount) else {
            return nil
        }
        let rawBase = UserDefaults.standard.string(forKey: baseURLDefaultsKey) ?? ""
        let baseURL = LinkshelfConfig.validateBaseURL(rawBase) ?? LinkshelfConfig.productionBaseURL
        return IngestCredentials(token: token, baseURL: baseURL)
    }

    static func deleteIngestCredentials() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: ingestService,
            kSecAttrAccount as String: ingestAccount,
        ]
        SecItemDelete(query as CFDictionary)
        UserDefaults.standard.removeObject(forKey: baseURLDefaultsKey)
    }

    /// Best-effort read of the main app's Keychain session when the sideloaded
    /// profile shares the main app's default keychain access group.
    static func loadSharedMainSessionToken() -> String? {
        loadGenericPassword(service: mainSessionService, account: mainSessionAccount)
    }

    private static func loadGenericPassword(service: String, account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let value = String(data: data, encoding: .utf8),
              !value.isEmpty else {
            return nil
        }
        return value
    }
}
