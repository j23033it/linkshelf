import Foundation

public enum DemoFixtures {
    public static let sampleAISettings = AISettingsResponse(
        aiProvider: .google, aiModel: AIProvider.google.defaultModel, aiApiKeyLast4: "4290",
        aiFallbackProvider: .engy, aiFallbackModel: AIProvider.engy.defaultModel,
        dailyLimit: 100, costLimit1h: 0.5, costLimit24h: 2, aiPaused: false,
        builtinPrices: [
            "openai": [AIProvider.openai.defaultModel: .init(inputPerMtok: 0.1, cachedInputPerMtok: 0.01,
                                                           cacheWritePerMtok: 0.125, outputPerMtok: 0.5)],
            "deepseek": [AIProvider.deepseek.defaultModel: .init(inputPerMtok: 0.3, cachedInputPerMtok: 0.006,
                                                               cacheWritePerMtok: 0.3, outputPerMtok: 1.2)],
            "engy": [AIProvider.engy.defaultModel: .init(inputPerMtok: 0.03, cachedInputPerMtok: 0.006,
                                                       cacheWritePerMtok: 0.03, outputPerMtok: 0.12)]
        ])

    public static let sampleAIUsage = AIUsageStatus(
        aiPaused: false, dailyLimitReached: false, today: 34, dailyLimit: 100, failedItems: 0,
        hour: .init(calls: 8, estimatedCost: 0, inputTokens: 14600, outputTokens: 1800,
                    cachedInputTokens: 300, cacheWriteTokens: 0, unknownTokens: 0, fallbackOperations: 0),
        day: .init(calls: 42, estimatedCost: 0, inputTokens: 79300, outputTokens: 9800,
                   cachedInputTokens: 1500, cacheWriteTokens: 0, unknownTokens: 0, fallbackOperations: 0),
        googleRate: [.init(model: AIProvider.google.defaultModel, minuteRequests: 3, minuteInputTokens: 5400,
                           dayRequests: 39, limits: .init(rpm: 15, tpm: 250000, rpd: 500))])

    public static func sampleItems(now: Date = Date()) -> [ItemSummary] {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let hourMs: Int64 = 60 * 60 * 1000
        let dayMs: Int64 = 24 * hourMs

        return [
            ItemSummary(
                id: "demo-1",
                kind: .x,
                titleSummary: "SwiftUIの触覚フィードバックを操作の意味ごとに使い分ける設計ガイド",
                sourceTitle: nil,
                author: "@swift_craft",
                canonicalURL: "https://x.com/i/status/1900000000000000001",
                createdAtMs: nowMs - 2 * hourMs,
                status: .done,
                tags: [
                    ItemTagRef(id: "t-swiftui", name: "SwiftUI"),
                    ItemTagRef(id: "t-haptics", name: "Haptics"),
                    ItemTagRef(id: "t-ios", name: "iOS"),
                ],
                read: false,
                favorite: true,
                hook: "選択・衝撃・通知の3系統を役割で分けると操作感が一気に明快になる",
                hasUnreadAddenda: true
            ),
            ItemSummary(
                id: "demo-2",
                kind: .web,
                titleSummary: "Cloudflare Workers無料枠で軽量バックエンドを運用するための実践メモ",
                sourceTitle: "Cloudflare Workers実践ガイド",
                author: nil,
                canonicalURL: "https://developers.cloudflare.com/workers/",
                createdAtMs: nowMs - 5 * hourMs,
                status: .done,
                tags: [
                    ItemTagRef(id: "t-cf", name: "Cloudflare"),
                    ItemTagRef(id: "t-workers", name: "Workers"),
                    ItemTagRef(id: "t-d1", name: "D1"),
                ],
                read: false,
                favorite: false,
                hook: "Queuesと毎時Cronで処理権を分けるとCPU上限10msでも安定運用できる"
            ),
            ItemSummary(
                id: "demo-3",
                kind: .x,
                titleSummary: nil,
                sourceTitle: "SideStoreのショートカット自動化で7日更新を完全放置する手順まとめ",
                author: "@ios_notes",
                canonicalURL: "https://x.com/i/status/1900000000000000003",
                createdAtMs: nowMs - dayMs - 3 * hourMs,
                status: .pending,
                fetchStatus: .done,
                tags: [
                    ItemTagRef(id: "t-sidestore", name: "SideStore"),
                    ItemTagRef(id: "t-ios", name: "iOS"),
                ],
                read: false,
                favorite: false,
                hook: nil
            ),
            ItemSummary(
                id: "demo-4",
                kind: .web,
                titleSummary: "AI APIの従量課金を暴走させないための予約・精算と上限設計",
                sourceTitle: "AI APIコスト制御設計",
                author: nil,
                canonicalURL: "https://example.com/articles/ai-cost-guardrails",
                createdAtMs: nowMs - 3 * dayMs,
                status: .done,
                tags: [
                    ItemTagRef(id: "t-ai", name: "AI"),
                    ItemTagRef(id: "t-design", name: "設計"),
                ],
                read: true,
                favorite: true,
                hook: "呼び出し前に最大見込み額を原子的に確保するfail-closed方式が安全"
            ),
        ]
    }

    public static let sampleLists: [ListSummary] = [
        ListSummary(
            id: "demo-list-1",
            name: "Cloudflare",
            icon: "☁️",
            description: "Cloudflare の製品・運用・Workers や D1 に関する記事",
            count: 1
        ),
        ListSummary(
            id: "demo-list-2",
            name: "iOS 開発",
            icon: "📱",
            description: "SwiftUI・Haptics・SideStore など iPhone アプリ制作の知見",
            count: 2
        ),
        ListSummary(
            id: "demo-list-3",
            name: "AI 運用",
            icon: "✨",
            description: "API 設計・コスト管理・プロンプトの工夫",
            count: 1
        ),
    ]

    public static let sampleTags: [TagSummary] = [
        TagSummary(id: "t-ios", name: "iOS", count: 2),
        TagSummary(id: "t-swiftui", name: "SwiftUI", count: 1),
        TagSummary(id: "t-haptics", name: "Haptics", count: 1),
        TagSummary(id: "t-cf", name: "Cloudflare", count: 1),
        TagSummary(id: "t-workers", name: "Workers", count: 1),
        TagSummary(id: "t-d1", name: "D1", count: 1),
        TagSummary(id: "t-sidestore", name: "SideStore", count: 1),
        TagSummary(id: "t-ai", name: "AI", count: 1),
        TagSummary(id: "t-design", name: "設計", count: 1),
    ]

    public static func sampleDetail(for itemID: String, now: Date = Date()) -> ItemDetail {
        let samples = sampleItems(now: now)
        return sampleDetail(for: samples.first { $0.id == itemID } ?? samples[0])
    }

    public static func sampleDetail(for item: ItemSummary) -> ItemDetail {
        let first = item.id == "demo-1"
        let list = sampleLists[item.id == "demo-2" ? 0 : item.id == "demo-4" ? 2 : 1]
        let point = AddendaWatermarkPoint(createdAtMs: item.createdAtMs + 3_600_000, id: "note-1")
        let hook = item.hook ?? item.displayTitle
        let body = first
            ? "選択が変わったら軽い振動を返し、保存が完了したら成功の振動を返します。操作のたびに同じ強さで振動させると、何が起きたか区別しづらくなります。"
            : hook
        return ItemDetail(
            id: item.id, url: item.canonicalURL, canonicalURL: item.canonicalURL, kind: item.kind,
            sourceTitle: item.sourceTitle, author: item.author, siteName: item.sourceSubtitle,
            contentText: first ? "触覚で伝えたいのは、ボタンに触れたこと？ それとも、保存が完了したこと？\n" + body : body,
            quotedContent: first ? [QuotedPost(
                postID: "1900000000000000002", url: "https://x.com/i/status/1900000000000000002",
                author: QuotedAuthor(name: "アプリ設計ノート", screenName: "design_notes"),
                text: "画面を見なくても操作の結果がわかるようにしたい。"
            )] : [],
            linkedContent: first ? [LinkedPage(
                url: "https://developer.apple.com/design/human-interface-guidelines/playing-haptics",
                title: "触覚フィードバックの設計", site: "Apple Developer"
            )] : [],
            threadPartial: false, titleSummary: item.titleSummary,
            detailSummary: item.status == .done ? DetailSummary(
                points: first ? ["選択の変更には軽い振動を使う", "成功と失敗を異なる振動で伝える", "設定で振動をオフにできるようにする"] : [hook],
                summary: body, hook: hook
            ) : nil,
            status: item.status, error: nil, createdAtMs: item.createdAtMs, publishedAtMs: item.createdAtMs - 600_000,
            fetchStatus: item.fetchStatus, fetchError: nil, readAtMs: item.read ? item.createdAtMs : nil,
            favoritedAtMs: item.favorite ? item.createdAtMs : nil, tags: item.tags,
            lists: [ItemListRef(id: list.id, name: list.name, icon: list.icon, addedBy: "ai")],
            addenda: first ? [ItemAddendum(
                id: point.id, text: "実機では連続操作も試して、振動が重ならないか確認しました。",
                sourceURL: "https://x.com/i/status/1900000000000000004", author: "@swift_craft",
                createdAtMs: point.createdAtMs, unread: item.hasUnreadAddenda
            )] : [],
            addendaWatermark: first ? AddendaWatermark(from: point, to: point, ids: [point.id]) : nil
        )
    }
}
