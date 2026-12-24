import Foundation

public enum DeepLinkAction: Equatable, Sendable {
    case save(String)
    case openItem(String)
}

public enum LinkshelfConfig {
    public static let appName = "linkshelf"
    public static let bundleIdentifier = "xyz.0030514.linkshelf"
    public static let shareExtensionBundleIdentifier = "xyz.0030514.linkshelf.share"
    public static let appGroupIdentifier = "group.xyz.0030514.linkshelf"
    public static let callbackURLScheme = "linkshelf"
    public static let productionBaseURL = URL(string: "https://linkshelf.0030514.xyz")!
    public static let sideStoreSourceURL = URL(
        string: "https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json"
    )!

    public static func makeSaveDeepLink(input: String) -> URL? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = callbackURLScheme
        components.host = "save"
        components.queryItems = [URLQueryItem(name: "text", value: trimmed)]
        return components.url
    }

    public static func makeItemDeepLink(itemID: String) -> URL? {
        let trimmed = itemID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = callbackURLScheme
        components.host = "item"
        components.path = "/\(trimmed)"
        return components.url
    }

    public static func parseDeepLink(_ url: URL) -> DeepLinkAction? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == callbackURLScheme,
              let host = components.host?.lowercased() else {
            return nil
        }

        switch host {
        case "save":
            let items = components.queryItems ?? []
            let raw = items.first(where: { $0.name == "url" })?.value
                ?? items.first(where: { $0.name == "text" })?.value
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return nil
            }
            return .save(trimmed)
        case "item":
            let trimmed = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard !trimmed.isEmpty else { return nil }
            return .openItem(trimmed)
        default:
            return nil
        }
    }

    public static func validateBaseURL(_ rawValue: String) -> URL? {
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host,
              !host.isEmpty else {
            return nil
        }
        guard components.user == nil, components.password == nil else {
            return nil
        }

        let isLocalHost = host == "localhost"
            || host == "127.0.0.1"
            || host.hasSuffix(".local")
            || host.hasPrefix("192.168.")
            || host.hasPrefix("10.")
        guard scheme == "https" || (scheme == "http" && isLocalHost) else {
            return nil
        }

        components.query = nil
        components.fragment = nil
        while components.path.hasSuffix("/") {
            components.path.removeLast()
        }
        return components.url
    }

    public static func isValidBearerToken(_ token: String) -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 43 else { return false }
        return trimmed.unicodeScalars.allSatisfy { scalar in
            (65...90).contains(scalar.value)
                || (97...122).contains(scalar.value)
                || (48...57).contains(scalar.value)
                || scalar.value == 95
                || scalar.value == 45
        }
    }

    public static func encodeShareSetupKey(token: String, baseURL: URL) -> String {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if baseURL == productionBaseURL {
            return trimmed
        }
        var components = URLComponents()
        components.scheme = "linkshelf-key"
        components.host = "v1"
        components.queryItems = [
            URLQueryItem(name: "token", value: trimmed),
            URLQueryItem(name: "base", value: baseURL.absoluteString),
        ]
        return components.string ?? trimmed
    }

    public static func parseShareSetupKey(_ raw: String) -> (token: String, baseURL: URL)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if isValidBearerToken(trimmed) {
            return (trimmed, productionBaseURL)
        }
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "linkshelf-key",
              let items = components.queryItems,
              let token = items.first(where: { $0.name == "token" })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              isValidBearerToken(token) else {
            return nil
        }
        if let rawBase = items.first(where: { $0.name == "base" })?.value {
            guard let base = validateBaseURL(rawBase) else { return nil }
            return (token, base)
        }
        return (token, productionBaseURL)
    }
}

public enum ServerEnvironment: Equatable, Sendable {
    case production
    case custom(URL)

    public var baseURL: URL {
        switch self {
        case .production:
            return LinkshelfConfig.productionBaseURL
        case let .custom(url):
            return url
        }
    }

    public var displayLabel: String {
        switch self {
        case .production:
            return "本番 (linkshelf.0030514.xyz)"
        case let .custom(url):
            return "開発用 (\(url.host ?? url.absoluteString))"
        }
    }
}
