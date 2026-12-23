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
    public var tags: [ItemTagRef]
    public var read: Bool
    public var favorite: Bool
    public let hook: String?
    public let thumbnail: String?
    public var hasUnreadAddenda: Bool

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

public struct DetailSummary: Codable, Sendable, Equatable {
    public let points: [String]
    public let summary: String
    public let hook: String?
}

public struct QuotedAuthor: Codable, Sendable, Equatable {
    public let name: String?
    public let screenName: String?

    enum CodingKeys: String, CodingKey {
        case name
        case screenName = "screen_name"
    }
}

public struct QuotedPost: Codable, Sendable, Equatable {
    public let postID: String
    public let url: String
    public let author: QuotedAuthor?
    public let text: String

    enum CodingKeys: String, CodingKey {
        case postID = "post_id"
        case url
        case author
        case text
    }
}

public struct LinkedPage: Codable, Sendable, Equatable {
    public let url: String
    public let title: String?
    public let site: String?
}

public struct ItemListRef: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let icon: String
    public let addedBy: String

    public init(id: String, name: String, icon: String, addedBy: String) {
        self.id = id
        self.name = name
        self.icon = icon
        self.addedBy = addedBy
    }

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case icon
        case addedBy = "added_by"
    }
}

public struct ItemAddendum: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let text: String
    public let sourceURL: String
    public let author: String?
    public let createdAtMs: Int64
    public let unread: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case text
        case sourceURL = "source_url"
        case author
        case createdAtMs = "created_at"
        case unread
    }
}

public struct AddendaWatermark: Codable, Sendable, Equatable {
    public let from: AddendaWatermarkPoint
    public let to: AddendaWatermarkPoint
    public let ids: [String]
}

public struct ItemDetail: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let url: String
    public let canonicalURL: String
    public let kind: ItemKind
    public let sourceTitle: String?
    public let author: String?
    public let siteName: String?
    public let contentText: String?
    public let quotedContent: [QuotedPost]
    public let linkedContent: [LinkedPage]
    public let threadPartial: Bool
    public let titleSummary: String?
    public let detailSummary: DetailSummary?
    public let status: ItemStatus
    public let error: String?
    public let createdAtMs: Int64
    public let publishedAtMs: Int64?
    public let fetchStatus: FetchStatus
    public let fetchError: String?
    public let readAtMs: Int64?
    public let favoritedAtMs: Int64?
    public let tags: [ItemTagRef]
    public var lists: [ItemListRef]
    public let addenda: [ItemAddendum]
    public let addendaWatermark: AddendaWatermark?

    enum CodingKeys: String, CodingKey {
        case id
        case url
        case canonicalURL = "canonical_url"
        case kind
        case sourceTitle = "source_title"
        case author
        case siteName = "site_name"
        case contentText = "content_text"
        case quotedContent = "quoted_content"
        case linkedContent = "linked_content"
        case threadPartial = "thread_partial"
        case titleSummary = "title_summary"
        case detailSummary = "detail_summary"
        case status
        case error
        case createdAtMs = "created_at"
        case publishedAtMs = "published_at"
        case fetchStatus = "fetch_status"
        case fetchError = "fetch_error"
        case readAtMs = "read_at"
        case favoritedAtMs = "favorited_at"
        case tags
        case lists
        case addenda
        case addendaWatermark = "addenda_watermark"
    }
}

public struct AddendaWatermarkPoint: Codable, Sendable, Equatable {
    public let createdAtMs: Int64
    public let id: String

    public init(createdAtMs: Int64, id: String) {
        self.createdAtMs = createdAtMs
        self.id = id
    }

    public init(from decoder: Decoder) throws {
        var values = try decoder.unkeyedContainer()
        createdAtMs = try values.decode(Int64.self)
        id = try values.decode(String.self)
        guard values.isAtEnd else {
            throw DecodingError.dataCorruptedError(in: values, debugDescription: "Expected [created_at, id]")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var values = encoder.unkeyedContainer()
        try values.encode(createdAtMs)
        try values.encode(id)
    }
}

public enum ItemDetailResult: Sendable, Equatable {
    case item(ItemDetail)
    case merged(into: String)
}

public enum ErrorStrings {
    public static func japaneseFetchError(_ code: String?) -> String {
        switch code {
        case "unsupported_x_url": return "X のポスト以外の URL のため、本文は取得しません。"
        case "fetch_attempts_exhausted": return "本文の取得を 3 回試みましたが、取得できませんでした。"
        case "fetch_interrupted": return "本文の取得が中断されました。"
        case "fetch_failed": return "本文を取得できませんでした。"
        case "timeout": return "本文の取得が時間切れになりました。"
        case "empty_content": return "本文が見つかりませんでした。"
        case "non_html": return "この形式のページからは本文を取得できません。"
        case "invalid_html": return "ページの内容を読み取れませんでした。"
        case "invalid_pdf": return "PDF の内容を読み取れませんでした。"
        case "response_too_large": return "ページが大きすぎるため、本文を取得できませんでした。"
        case "redirect_without_location": return "ページの転送先を確認できませんでした。"
        case "html_parse_limit": return "ページが大きいため、本文の一部のみを取得しています。"
        case "markdown_fallback": return "本文の変換に失敗したため、別の方法で抽出しています。"
        case "markdown_failed": return "本文を変換できませんでした。"
        case "syndication_may_truncate": return "予備の API で取得したため、本文が省略されている可能性があります。"
        case "quote_unavailable": return "引用元を取得できませんでした。"
        case "too_many_refs": return "引用やリンクが多すぎるため、既存の記事との照合ができませんでした。"
        default: return "本文を取得できませんでした。"
        }
    }

    public static func japaneseAIError(_ code: String?) -> String {
        switch code {
        case "quote_cycle": return "引用の関係が循環しているため、追記の判定ができませんでした。"
        case "list_changed": return "リストの中身が変わったため削除しませんでした。件数を確認してから、もう一度お試しください。"
        case "resummary_unavailable": return "この記事は引用の追記として処理済みのため、再要約できません。"
        case "addendum_failed": return "引用元の記事への追記の判定に失敗しました。もう一度お試しください。"
        case "addenda_limit": return "この記事への追記が上限（100 件）に達しているため、追記できませんでした。"
        case "invalid_search": return "検索キーワードは 300 文字・12 語以内で入力してください。"
        case "invalid_cursor": return "ページの情報を更新できませんでした。一覧を再読み込みしてください。"
        case "invalid_filter": return "絞り込みの指定に誤りがあります。一覧を開き直してください。"
        case "invalid_favorite": return "お気に入りの指定に誤りがあります。画面を開き直してください。"
        case "invalid_list": return "入力内容に誤りがあります。リストの名前・アイコン・説明を確認してください。"
        case "list_limit": return "リストが上限（100 個）に達しました。不要なリストを削除してください。"
        case "invalid_classification": return "分類の指定に誤りがあります。タグは 20 個・各 64 文字以内で入力してください。"
        case "not_found": return "アイテムまたはリストが見つかりませんでした。"
        case "invalid_url": return "URL の形式が正しくありません。http または https で始まる URL を入力してください。"
        case "ai_busy": return "現在要約中です。完了してから再度お試しください。"
        case "invalid_ai_settings": return "AI 設定の入力内容に誤りがあります。サービス・モデル・上限の値を確認してください。"
        case "invalid_model_price": return "単価の入力内容に誤りがあります。モデル名と単価を確認してください。"
        case "invalid_api_key": return "API キーの形式が正しくありません。入力内容を確認してください。"
        case "ai_not_configured": return "AI の設定が完了していません。設定画面でサービスと API キーを登録してください。"
        case "unknown_model_price": return "モデルの単価が設定されていません。設定画面で単価を登録してください。"
        case "ai_admission_deferred": return "AI 処理を受け付けられませんでした。費用の上限や停止状態を確認してください。"
        case "ai_item_call_limit": return "このアイテムの AI 呼び出し回数が上限に達しました。再開するには手動で再要約してください。"
        case "gateway_429": return "AI サービスが混み合っているか、利用制限に達しました。しばらく待ってからお試しください。"
        case "ai_http_400": return "AI サービスが入力形式を受け付けませんでした。モデルと対応形式を確認してください。"
        case "ai_http_401": return "AI サービスの認証に失敗しました。API キーを確認してください。"
        case "ai_http_402": return "AI サービスの残高や支払い設定を確認してください。"
        case "ai_http_403": return "AI サービスの利用が許可されていません。API キーの権限を確認してください。"
        case "ai_payment_required": return "予備の engy が支払いエラーを返したため、AI 処理を停止しました。残高を確認してから再開してください。"
        case "cost_limit": return "費用の上限に達したため、AI 処理を停止しました。設定画面で使用量を確認してください。"
        case "usage_unrecognized": return "使用量を確認できなかったため、安全のため AI 処理を停止しました。設定画面を確認してください。"
        case "api_key_unavailable": return "API キーを読み出せませんでした。設定画面でキーを再保存してください。"
        case "settings_changed": return "設定が変更されました。画面を再読み込みしてください。"
        case "ai_input_too_large": return "本文が長すぎるため、要約できませんでした。"
        case "taxonomy_too_large": return "タグまたはリストが多すぎるため、要約できませんでした。不要な分類を整理してください。"
        case "content_unavailable": return "本文を取得できていないため、要約できませんでした。"
        case "empty_content": return "本文が見つからなかったため、要約できませんでした。"
        case "invalid_ai_output": return "AI の出力を正しく処理できませんでした。もう一度「再要約」をお試しください。"
        case "invalid_ai_list": return "AI が指定したリストが見つかりませんでした。もう一度「再要約」をお試しください。"
        case "invalid_ai_language": return "AI の出力が日本語ではなかったため、要約できませんでした。もう一度「再要約」をお試しください。"
        case "invalid_ai_response": return "AI から正しい応答を受け取れませんでした。時間をおいて再度お試しください。"
        case "ai_network_error": return "AI サービスに接続できませんでした。ネットワーク接続を確認するか、しばらく待ってお試しください。"
        case "ai_timeout": return "AI サービスの応答が時間切れになりました。しばらく待ってから再要約をお試しください。"
        case "ai_failed": return "AI の処理に失敗しました。しばらく待ってから再要約をお試しください。"
        case "processing_interrupted": return "要約処理が中断されました。メニューから再要約をお試しください。"
        case "authentication_failed": return "認証できませんでした。パスキーや合言葉を確認してください。"
        case "rate_limited": return "連続して失敗したため、一時的に受け付けを停止しています。15 分ほど待ってからお試しください。"
        case "unauthorized": return "ログインの有効期限が切れました。ログインし直してください。"
        case "origin_forbidden": return "アクセス元を確認できませんでした。画面を開き直してください。"
        case "setup_closed": return "初期設定は完了しています。パスキーでログインしてください。"
        case "setup_unavailable": return "初期設定を利用できません。サーバーの設定を確認してください。"
        case "last_passkey_or_not_found": return "最後のパスキーは削除できません。"
        case "registration_conflict": return "このパスキーを登録できませんでした。画面を開き直してください。"
        case "invalid_name": return "名前は 1〜100 文字で入力してください。"
        case "tag_suggest_cooldown": return "タグの候補は 60 秒に 1 回まで作成できます。しばらく待ってからお試しください。"
        case "too_many_tags": return "タグが多すぎるため、統合候補を作成できませんでした。タグを整理してからお試しください。"
        case "invalid_tag_suggestions": return "統合の指定に誤りがあります。候補を作り直してください。"
        case "daily_limit_reached": return "今日の処理件数が上限に達しました。続きは明日処理します。"
        case "ai_paused": return "AI 処理を停止しています。設定画面で使用量を確認してください。"
        default: return "要約できませんでした。"
        }
    }
}

public struct SaveItemResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let id: String
    public let duplicate: Bool
    public let canonicalURL: String

    private enum CodingKeys: String, CodingKey {
        case ok
        case id
        case duplicate
        case canonicalURL = "canonical_url"
    }

    public init(ok: Bool, id: String, duplicate: Bool, canonicalURL: String) {
        self.ok = ok
        self.id = id
        self.duplicate = duplicate
        self.canonicalURL = canonicalURL
    }
}

public struct CreateListResponse: Codable, Equatable, Sendable {
    public let id: String

    public init(id: String) {
        self.id = id
    }
}

public struct DeleteListItemsResponse: Codable, Equatable, Sendable {
    public let deletedIDs: [String]
    public let deletedItems: Int

    private enum CodingKeys: String, CodingKey {
        case deletedIDs = "deleted_ids"
        case deletedItems = "deleted_items"
    }

    public init(deletedIDs: [String], deletedItems: Int) {
        self.deletedIDs = deletedIDs
        self.deletedItems = deletedItems
    }
}

public typealias TagSuggestionView = TagSummary

public struct TagMergeTarget: Codable, Equatable, Sendable {
    public let id: String?
    public let name: String
    public let count: Int

    public init(id: String?, name: String, count: Int) {
        self.id = id
        self.name = name
        self.count = count
    }
}

public struct TagMergeSuggestion: Codable, Equatable, Sendable {
    public let target: TagMergeTarget
    public let sources: [TagSuggestionView]

    public init(target: TagMergeTarget, sources: [TagSuggestionView]) {
        self.target = target
        self.sources = sources
    }
}

public struct TagRenameSuggestion: Codable, Equatable, Sendable {
    public let from: TagSuggestionView
    public let to: String

    public init(from: TagSuggestionView, to: String) {
        self.from = from
        self.to = to
    }
}

public struct TagSuggestionsResponse: Codable, Equatable, Sendable {
    public let merges: [TagMergeSuggestion]
    public let renames: [TagRenameSuggestion]

    public init(merges: [TagMergeSuggestion], renames: [TagRenameSuggestion]) {
        self.merges = merges
        self.renames = renames
    }
}

public struct TagMergeApply: Codable, Equatable, Sendable {
    public let targetName: String
    public let sourceIDs: [String]

    private enum CodingKeys: String, CodingKey {
        case targetName = "target_name"
        case sourceIDs = "source_ids"
    }

    public init(targetName: String, sourceIDs: [String]) {
        self.targetName = targetName
        self.sourceIDs = sourceIDs
    }
}

public struct TagRenameApply: Codable, Equatable, Sendable {
    public let tagID: String
    public let name: String

    private enum CodingKeys: String, CodingKey {
        case tagID = "tag_id"
        case name
    }

    public init(tagID: String, name: String) {
        self.tagID = tagID
        self.name = name
    }
}

public struct TagApplyRequest: Codable, Equatable, Sendable {
    public let merges: [TagMergeApply]
    public let renames: [TagRenameApply]

    public init(merges: [TagMergeApply], renames: [TagRenameApply]) {
        self.merges = merges
        self.renames = renames
    }
}

public struct TagApplyResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let merged: Int
    public let renamed: Int
    public let skipped: Int

    public init(ok: Bool, merged: Int, renamed: Int, skipped: Int) {
        self.ok = ok
        self.merged = merged
        self.renamed = renamed
        self.skipped = skipped
    }
}


public enum AIProvider: String, Codable, CaseIterable, Sendable, Equatable {
    case google, openai, deepseek, engy

    public var isRecommended: Bool { self == .google }

    public var displayName: String {
        switch self {
        case .google: "Google Gemini"
        case .openai: "OpenAI"
        case .deepseek: "DeepSeek"
        case .engy: "engy"
        }
    }

    public var tagline: String {
        switch self {
        case .google: "無料枠あり・おすすめ"
        case .openai: "高精度な要約"
        case .deepseek: "低コスト"
        case .engy: "DeepSeek 予備向け"
        }
    }

    public var defaultModel: String {
        switch self {
        case .google: "gemini-3.1-flash-lite"
        case .openai: "gpt-6-luna"
        case .deepseek: "deepseek-flash"
        case .engy: "deepseek-v4.1-flash-1017"
        }
    }

    public var keyGuideURL: URL {
        switch self {
        case .google: URL(string: "https://aistudio.google.com/apikey")!
        case .openai: URL(string: "https://platform.openai.com/api-keys")!
        case .deepseek: URL(string: "https://platform.deepseek.com/api_keys")!
        case .engy: URL(string: "https://engy.ai/dashboard")!
        }
    }
}

public enum AIServiceSlot: String, Codable, Sendable, Equatable {
    case primary, fallback
}

public struct AIWindowUsage: Codable, Equatable, Sendable {
    public var calls: Int
    public var estimatedCost: Double
    public var inputTokens: Int
    public var outputTokens: Int
    public var cachedInputTokens: Int
    public var cacheWriteTokens: Int
    public var unknownTokens: Int
    public var fallbackOperations: Int

    public init(
        calls: Int,
        estimatedCost: Double,
        inputTokens: Int,
        outputTokens: Int,
        cachedInputTokens: Int,
        cacheWriteTokens: Int,
        unknownTokens: Int,
        fallbackOperations: Int
    ) {
        self.calls = calls
        self.estimatedCost = estimatedCost
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cachedInputTokens = cachedInputTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.unknownTokens = unknownTokens
        self.fallbackOperations = fallbackOperations
    }

    private enum CodingKeys: String, CodingKey {
        case calls
        case estimatedCost = "estimated_cost"
        case inputTokens = "input_tokens"
        case outputTokens = "output_tokens"
        case cachedInputTokens = "cached_input_tokens"
        case cacheWriteTokens = "cache_write_tokens"
        case unknownTokens = "unknown_tokens"
        case fallbackOperations = "fallback_operations"
    }
}

public struct GoogleRateLimits: Codable, Equatable, Sendable {
    public var rpm: Int
    public var tpm: Int
    public var rpd: Int

    public init(
        rpm: Int,
        tpm: Int,
        rpd: Int
    ) {
        self.rpm = rpm
        self.tpm = tpm
        self.rpd = rpd
    }

    private enum CodingKeys: String, CodingKey {
        case rpm
        case tpm
        case rpd
    }
}

public struct GoogleRateEntry: Codable, Equatable, Sendable {
    public var model: String
    public var minuteRequests: Int
    public var minuteInputTokens: Int
    public var dayRequests: Int
    public var limits: GoogleRateLimits?

    public init(
        model: String,
        minuteRequests: Int,
        minuteInputTokens: Int,
        dayRequests: Int,
        limits: GoogleRateLimits? = nil
    ) {
        self.model = model
        self.minuteRequests = minuteRequests
        self.minuteInputTokens = minuteInputTokens
        self.dayRequests = dayRequests
        self.limits = limits
    }

    private enum CodingKeys: String, CodingKey {
        case model
        case minuteRequests = "minute_requests"
        case minuteInputTokens = "minute_input_tokens"
        case dayRequests = "day_requests"
        case limits
    }
}

public struct AIUsageStatus: Codable, Equatable, Sendable {
    public var aiPaused: Bool
    public var dailyLimitReached: Bool
    public var pauseReason: String?
    public var today: Int
    public var dailyLimit: Int
    public var failedItems: Int?
    public var hour: AIWindowUsage?
    public var day: AIWindowUsage?
    public var unknownUsagePaths: [String]
    public var googleRate: [GoogleRateEntry]

    public init(
        aiPaused: Bool,
        dailyLimitReached: Bool,
        pauseReason: String? = nil,
        today: Int,
        dailyLimit: Int,
        failedItems: Int? = nil,
        hour: AIWindowUsage? = nil,
        day: AIWindowUsage? = nil,
        unknownUsagePaths: [String] = [],
        googleRate: [GoogleRateEntry] = []
    ) {
        self.aiPaused = aiPaused
        self.dailyLimitReached = dailyLimitReached
        self.pauseReason = pauseReason
        self.today = today
        self.dailyLimit = dailyLimit
        self.failedItems = failedItems
        self.hour = hour
        self.day = day
        self.unknownUsagePaths = unknownUsagePaths
        self.googleRate = googleRate
    }

    private enum CodingKeys: String, CodingKey {
        case aiPaused = "ai_paused"
        case dailyLimitReached = "daily_limit_reached"
        case pauseReason = "pause_reason"
        case today
        case dailyLimit = "daily_limit"
        case failedItems = "failed_items"
        case hour
        case day
        case unknownUsagePaths = "unknown_usage_paths"
        case googleRate = "google_rate"
    }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        aiPaused = try box.decode(Bool.self, forKey: .aiPaused)
        dailyLimitReached = try box.decode(Bool.self, forKey: .dailyLimitReached)
        pauseReason = try box.decodeIfPresent(String.self, forKey: .pauseReason)
        today = try box.decode(Int.self, forKey: .today)
        dailyLimit = try box.decode(Int.self, forKey: .dailyLimit)
        failedItems = try box.decodeIfPresent(Int.self, forKey: .failedItems)
        // Legacy responses can contain incomplete windows. Never display missing costs as zero.
        hour = try? box.decode(AIWindowUsage.self, forKey: .hour)
        day = try? box.decode(AIWindowUsage.self, forKey: .day)
        unknownUsagePaths = try box.decodeIfPresent([String].self, forKey: .unknownUsagePaths) ?? []
        googleRate = try box.decodeIfPresent([GoogleRateEntry].self, forKey: .googleRate) ?? []
    }
}

public struct AIModelPrice: Codable, Equatable, Sendable {
    public var inputPerMtok: Double
    public var cachedInputPerMtok: Double
    public var cacheWritePerMtok: Double
    public var outputPerMtok: Double
    public var accounting: String?

    public init(
        inputPerMtok: Double,
        cachedInputPerMtok: Double,
        cacheWritePerMtok: Double,
        outputPerMtok: Double,
        accounting: String? = nil
    ) {
        self.inputPerMtok = inputPerMtok
        self.cachedInputPerMtok = cachedInputPerMtok
        self.cacheWritePerMtok = cacheWritePerMtok
        self.outputPerMtok = outputPerMtok
        self.accounting = accounting
    }

    private enum CodingKeys: String, CodingKey {
        case inputPerMtok = "input_per_mtok"
        case cachedInputPerMtok = "cached_input_per_mtok"
        case cacheWritePerMtok = "cache_write_per_mtok"
        case outputPerMtok = "output_per_mtok"
        case accounting
    }

    public var isValid: Bool {
        [inputPerMtok, cacheWritePerMtok, outputPerMtok].allSatisfy {
            $0.isFinite && (0.001...1_000_000).contains($0)
        } && cachedInputPerMtok.isFinite && cachedInputPerMtok >= 0 && cachedInputPerMtok <= inputPerMtok
    }
}

public struct AIPriceOverride: Codable, Equatable, Sendable {
    public var provider: AIProvider
    public var model: String
    public var inputPerMtok: Double
    public var cachedInputPerMtok: Double
    public var cacheWritePerMtok: Double
    public var outputPerMtok: Double

    public init(
        provider: AIProvider,
        model: String,
        inputPerMtok: Double,
        cachedInputPerMtok: Double,
        cacheWritePerMtok: Double,
        outputPerMtok: Double
    ) {
        self.provider = provider
        self.model = model
        self.inputPerMtok = inputPerMtok
        self.cachedInputPerMtok = cachedInputPerMtok
        self.cacheWritePerMtok = cacheWritePerMtok
        self.outputPerMtok = outputPerMtok
    }

    private enum CodingKeys: String, CodingKey {
        case provider
        case model
        case inputPerMtok = "input_per_mtok"
        case cachedInputPerMtok = "cached_input_per_mtok"
        case cacheWritePerMtok = "cache_write_per_mtok"
        case outputPerMtok = "output_per_mtok"
    }

    public init(provider: AIProvider, model: String, price: AIModelPrice) {
        self.init(provider: provider, model: model, inputPerMtok: price.inputPerMtok,
                  cachedInputPerMtok: price.cachedInputPerMtok, cacheWritePerMtok: price.cacheWritePerMtok,
                  outputPerMtok: price.outputPerMtok)
    }

    public var price: AIModelPrice {
        .init(inputPerMtok: inputPerMtok, cachedInputPerMtok: cachedInputPerMtok,
              cacheWritePerMtok: cacheWritePerMtok, outputPerMtok: outputPerMtok)
    }
}

public struct AISettingsResponse: Codable, Equatable, Sendable {
    public var aiProvider: AIProvider?
    public var aiModel: String?
    public var aiApiKeyLast4: String?
    public var aiFallbackProvider: AIProvider?
    public var aiFallbackModel: String?
    public var aiFallbackApiKeyLast4: String?
    public var aiPrimaryCooldownUntil: Int64?
    public var dailyLimit: Int
    public var costLimit1h: Double
    public var costLimit24h: Double
    public var aiPaused: Bool
    public var pauseReason: String?
    public var builtinPrices: [String:[String:AIModelPrice]]
    public var priceOverrides: [AIPriceOverride]

    public init(
        aiProvider: AIProvider? = nil,
        aiModel: String? = nil,
        aiApiKeyLast4: String? = nil,
        aiFallbackProvider: AIProvider? = nil,
        aiFallbackModel: String? = nil,
        aiFallbackApiKeyLast4: String? = nil,
        aiPrimaryCooldownUntil: Int64? = nil,
        dailyLimit: Int,
        costLimit1h: Double,
        costLimit24h: Double,
        aiPaused: Bool,
        pauseReason: String? = nil,
        builtinPrices: [String:[String:AIModelPrice]],
        priceOverrides: [AIPriceOverride] = []
    ) {
        self.aiProvider = aiProvider
        self.aiModel = aiModel
        self.aiApiKeyLast4 = aiApiKeyLast4
        self.aiFallbackProvider = aiFallbackProvider
        self.aiFallbackModel = aiFallbackModel
        self.aiFallbackApiKeyLast4 = aiFallbackApiKeyLast4
        self.aiPrimaryCooldownUntil = aiPrimaryCooldownUntil
        self.dailyLimit = dailyLimit
        self.costLimit1h = costLimit1h
        self.costLimit24h = costLimit24h
        self.aiPaused = aiPaused
        self.pauseReason = pauseReason
        self.builtinPrices = builtinPrices
        self.priceOverrides = priceOverrides
    }

    private enum CodingKeys: String, CodingKey {
        case aiProvider = "ai_provider"
        case aiModel = "ai_model"
        case aiApiKeyLast4 = "ai_api_key_last4"
        case aiFallbackProvider = "ai_fallback_provider"
        case aiFallbackModel = "ai_fallback_model"
        case aiFallbackApiKeyLast4 = "ai_fallback_api_key_last4"
        case aiPrimaryCooldownUntil = "ai_primary_cooldown_until"
        case dailyLimit = "daily_limit"
        case costLimit1h = "cost_limit_1h"
        case costLimit24h = "cost_limit_24h"
        case aiPaused = "ai_paused"
        case pauseReason = "pause_reason"
        case builtinPrices = "builtin_prices"
        case priceOverrides = "price_overrides"
    }

    public func price(provider: AIProvider, model: String) -> AIModelPrice? {
        if let override = priceOverrides.first(where: { $0.provider == provider && $0.model == model }) {
            return override.price
        }
        if provider == .google {
            return .init(inputPerMtok: 0, cachedInputPerMtok: 0, cacheWritePerMtok: 0,
                         outputPerMtok: 0, accounting: "google_free_tier")
        }
        return builtinPrices[provider.rawValue]?[model]
    }
}

public struct AISettingsUpdateRequest: Encodable, Equatable, Sendable {
    public var aiProvider: AIProvider?
    public var aiModel: String?
    // nil omits the field, .some(nil) explicitly disables fallback.
    public var aiFallbackProvider: AIProvider??
    public var aiFallbackModel: String?
    public var dailyLimit: Int?
    public var costLimit1h: Double?
    public var costLimit24h: Double?

    public init(
        aiProvider: AIProvider? = nil,
        aiModel: String? = nil,
        aiFallbackProvider: AIProvider?? = nil,
        aiFallbackModel: String? = nil,
        dailyLimit: Int? = nil,
        costLimit1h: Double? = nil,
        costLimit24h: Double? = nil
    ) {
        self.aiProvider = aiProvider
        self.aiModel = aiModel
        self.aiFallbackProvider = aiFallbackProvider
        self.aiFallbackModel = aiFallbackModel
        self.dailyLimit = dailyLimit
        self.costLimit1h = costLimit1h
        self.costLimit24h = costLimit24h
    }

    private enum CodingKeys: String, CodingKey {
        case aiProvider = "ai_provider"
        case aiModel = "ai_model"
        case aiFallbackProvider = "ai_fallback_provider"
        case aiFallbackModel = "ai_fallback_model"
        case dailyLimit = "daily_limit"
        case costLimit1h = "cost_limit_1h"
        case costLimit24h = "cost_limit_24h"
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(aiProvider, forKey: .aiProvider)
        try container.encodeIfPresent(aiModel, forKey: .aiModel)
        if let fallback = aiFallbackProvider {
            if let value = fallback {
                try container.encode(value, forKey: .aiFallbackProvider)
            } else {
                try container.encodeNil(forKey: .aiFallbackProvider)
            }
        }
        try container.encodeIfPresent(aiFallbackModel, forKey: .aiFallbackModel)
        try container.encodeIfPresent(dailyLimit, forKey: .dailyLimit)
        try container.encodeIfPresent(costLimit1h, forKey: .costLimit1h)
        try container.encodeIfPresent(costLimit24h, forKey: .costLimit24h)
    }
}

public struct AITestResult: Codable, Equatable, Sendable {
    public var ok: Bool
    public var reason: String
    public var error: String?
    public var httpStatus: Int?
    public var durationMs: Int
    public var unknownUsagePaths: [String]

    public init(
        ok: Bool,
        reason: String,
        error: String? = nil,
        httpStatus: Int? = nil,
        durationMs: Int,
        unknownUsagePaths: [String] = []
    ) {
        self.ok = ok
        self.reason = reason
        self.error = error
        self.httpStatus = httpStatus
        self.durationMs = durationMs
        self.unknownUsagePaths = unknownUsagePaths
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case reason
        case error
        case httpStatus = "http_status"
        case durationMs = "duration_ms"
        case unknownUsagePaths = "unknown_usage_paths"
    }
}

public struct AIKeySaveResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var last4: String

    public init(
        ok: Bool,
        last4: String
    ) {
        self.ok = ok
        self.last4 = last4
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case last4
    }
}
