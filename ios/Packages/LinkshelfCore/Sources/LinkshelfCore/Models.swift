import Foundation

public enum ItemKind: String, Codable, Sendable, Equatable {
    case x
    case web

    public var badgeLabel: String {
        switch self {
        case .x: return "X"
        case .web: return "Web"
        }
    }
}

public enum ItemStatus: String, Codable, Sendable, Equatable {
    case pending
    case processing
    case done
    case failed
}

public enum FetchStatus: String, Codable, Sendable, Equatable {
    case pending
    case fetching
    case done
    case failed
}

public struct ItemTagRef: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct ItemSummary: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let kind: ItemKind
    public let titleSummary: String?
    public let sourceTitle: String?
    public let author: String?
    public let canonicalURL: String
    public let createdAtMs: Int64
    public let status: ItemStatus
    public let error: String?
    public let fetchStatus: FetchStatus
    public let fetchError: String?
    public let tags: [ItemTagRef]
    public var read: Bool
    public var favorite: Bool
    public let hook: String?
    public let thumbnail: String?
    public let hasUnreadAddenda: Bool

    public init(
        id: String,
        kind: ItemKind,
        titleSummary: String?,
        sourceTitle: String?,
        author: String?,
        canonicalURL: String,
        createdAtMs: Int64,
        status: ItemStatus,
        error: String? = nil,
        fetchStatus: FetchStatus = .done,
        fetchError: String? = nil,
        tags: [ItemTagRef] = [],
        read: Bool = false,
        favorite: Bool = false,
        hook: String? = nil,
        thumbnail: String? = nil,
        hasUnreadAddenda: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.titleSummary = titleSummary
        self.sourceTitle = sourceTitle
        self.author = author
        self.canonicalURL = canonicalURL
        self.createdAtMs = createdAtMs
        self.status = status
        self.error = error
        self.fetchStatus = fetchStatus
        self.fetchError = fetchError
        self.tags = tags
        self.read = read
        self.favorite = favorite
        self.hook = hook
        self.thumbnail = thumbnail
        self.hasUnreadAddenda = hasUnreadAddenda
    }

    enum CodingKeys: String, CodingKey {
        case id
        case kind
        case titleSummary = "title_summary"
        case sourceTitle = "source_title"
        case author
        case canonicalURL = "canonical_url"
        case createdAtMs = "created_at"
        case status
        case error
        case fetchStatus = "fetch_status"
        case fetchError = "fetch_error"
        case tags
        case read
        case favorite
        case hook
        case thumbnail
        case hasUnreadAddenda = "has_unread_addenda"
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        kind = try container.decode(ItemKind.self, forKey: .kind)
        titleSummary = try container.decodeIfPresent(String.self, forKey: .titleSummary)
        sourceTitle = try container.decodeIfPresent(String.self, forKey: .sourceTitle)
        author = try container.decodeIfPresent(String.self, forKey: .author)
        canonicalURL = try container.decode(String.self, forKey: .canonicalURL)
        createdAtMs = try container.decode(Int64.self, forKey: .createdAtMs)
        status = try container.decode(ItemStatus.self, forKey: .status)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        fetchStatus = try container.decodeIfPresent(FetchStatus.self, forKey: .fetchStatus) ?? .done
        fetchError = try container.decodeIfPresent(String.self, forKey: .fetchError)
        tags = try container.decodeIfPresent([ItemTagRef].self, forKey: .tags) ?? []
        read = try container.decodeIfPresent(Bool.self, forKey: .read) ?? false
        favorite = try container.decodeIfPresent(Bool.self, forKey: .favorite) ?? false
        hook = try container.decodeIfPresent(String.self, forKey: .hook)
        thumbnail = try container.decodeIfPresent(String.self, forKey: .thumbnail)
        hasUnreadAddenda = try container.decodeIfPresent(Bool.self, forKey: .hasUnreadAddenda) ?? false
    }

    public var displayTitle: String {
        if let titleSummary, !titleSummary.isEmpty {
            return titleSummary
        }
        if let sourceTitle, !sourceTitle.isEmpty {
            return sourceTitle
        }
        return canonicalURL
    }

    public var isAwaitingFirstSummary: Bool {
        (status == .pending || status == .processing) && (titleSummary?.isEmpty ?? true)
    }

    public var sourceSubtitle: String {
        if kind == .x, let author, !author.isEmpty {
            return author
        }
        if let host = URL(string: canonicalURL)?.host {
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return canonicalURL
    }

    public var createdAtDate: Date {
        Date(timeIntervalSince1970: TimeInterval(createdAtMs) / 1000.0)
    }
}

public struct ItemsPageResponse: Codable, Sendable, Equatable {
    public let items: [ItemSummary]
    public let nextCursor: String?

    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
    }

    public init(items: [ItemSummary], nextCursor: String?) {
        self.items = items
        self.nextCursor = nextCursor
    }
}

public enum HomeFilter: String, CaseIterable, Sendable {
    case all
    case unread
    case favorites

    public var title: String {
        switch self {
        case .all: return "すべて"
        case .unread: return "未読"
        case .favorites: return "お気に入り"
        }
    }

    public var queryValue: String? {
        switch self {
        case .all: return nil
        case .unread: return "unread"
        case .favorites: return "favorites"
        }
    }

    public func matches(_ item: ItemSummary) -> Bool {
        switch self {
        case .all: return true
        case .unread: return !item.read
        case .favorites: return item.favorite
        }
    }
}

public struct TagSummary: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let count: Int

    public init(id: String, name: String, count: Int) {
        self.id = id
        self.name = name
        self.count = count
    }
}

public struct ListSummary: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let icon: String
    public let description: String
    public let count: Int

    public init(id: String, name: String, icon: String, description: String, count: Int) {
        self.id = id
        self.name = name
        self.icon = icon
        self.description = description
        self.count = count
    }
}

public struct MobileTokenExchangeResponse: Codable, Sendable, Equatable {
    public let token: String
    public let expiresAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case token
        case expiresAtMs = "expires_at"
    }

    public init(token: String, expiresAtMs: Int64) {
        self.token = token
        self.expiresAtMs = expiresAtMs
    }
}

public struct AuthMeResponse: Codable, Sendable, Equatable {
    public let authenticated: Bool

    public init(authenticated: Bool) {
        self.authenticated = authenticated
    }
}

public struct FavoriteUpdateResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let favorite: Bool
    public let favoritedAtMs: Int64?

    enum CodingKeys: String, CodingKey {
        case ok
        case favorite
        case favoritedAtMs = "favorited_at"
    }

    public init(ok: Bool, favorite: Bool, favoritedAtMs: Int64?) {
        self.ok = ok
        self.favorite = favorite
        self.favoritedAtMs = favoritedAtMs
    }
}
