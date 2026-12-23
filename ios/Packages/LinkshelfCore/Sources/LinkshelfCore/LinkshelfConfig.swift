import Foundation

public enum LinkshelfConfig {
    public static let appName = "linkshelf"
    public static let bundleIdentifier = "xyz.0030514.linkshelf"
    public static let callbackURLScheme = "linkshelf"
    public static let productionBaseURL = URL(string: "https://linkshelf.0030514.xyz")!
    public static let sideStoreSourceURL = URL(
        string: "https://github.com/j23033it/linkshelf/releases/download/ios-latest/source.json"
    )!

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
