import Foundation

public enum DemoFixtures {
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
}
