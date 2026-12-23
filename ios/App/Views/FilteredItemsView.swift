import LinkshelfCore
import SwiftUI

@MainActor
struct FilteredItemsView: View {
    let session: SessionStore
    private let tag: TagSummary?
    private let list: ListSummary?
    @State private var query = ""
    @State private var rows: [ItemSummary] = []
    @State private var cursor: String?
    @State private var loading = false
    @State private var failure: String?
    @State private var generation = 0
    @State private var loadedQuery: String?

    init(session: SessionStore, tag: TagSummary) {
        self.session = session
        self.tag = tag
        self.list = nil
    }

    init(session: SessionStore, list: ListSummary) {
        self.session = session
        self.list = list
        self.tag = nil
    }

    private var title: String {
        if let tag {
            let count = session.tags.first { $0.id == tag.id }?.count ?? 0
            return "#\(tag.name)（\(count)件）"
        }
        guard let list else { return "" }
        let count = session.lists.first { $0.id == list.id }?.count ?? 0
        return "\(list.icon) \(list.name)（\(count)件）"
    }

    var body: some View {
        let counts = Dictionary(uniqueKeysWithValues: session.tags.map { ($0.name, $0.count) })
        List {
            ForEach(DateSectionFormatter.groupByDay(rows)) { section in
                Section(section.title) {
                    ForEach(section.items) { item in
                        LibraryRow(session: session, item: item, tagCounts: counts) { updated in
                            if let index = rows.firstIndex(where: { $0.id == updated.id }) {
                                rows[index] = updated
                            }
                        }
                    }
                }
            }
            if let failure {
                Text(failure).foregroundStyle(.secondary)
                Button("再読み込み") { Task { await load(more: cursor != nil) } }
            } else if loading {
                ProgressView().frame(maxWidth: .infinity)
            } else if let cursor {
                ProgressView().frame(maxWidth: .infinity)
                    .onAppear { Task { await load(more: true, expected: cursor) } }
            } else if rows.isEmpty {
                ContentUnavailableView("アイテムはありません", systemImage: "bookmark")
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "アイテムを検索")
        .task(id: query) {
            if loadedQuery != query {
                rows = []
                cursor = nil
                failure = nil
            }
            if !query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            }
            await load()
        }
        .refreshable {
            HapticEngine.shared.impactMedium(enabled: session.preferences.hapticsEnabled)
            await load()
        }
        .onChange(of: session.deletedItemIDs) {
            rows.removeAll { session.deletedItemIDs.contains($0.id) }
        }
    }

    private func load(more: Bool = false, expected: String? = nil) async {
        if more && (loading || cursor == nil || (expected != nil && expected != cursor)) { return }
        generation += 1
        let request = generation
        let term = query
        loading = true
        failure = nil
        if !more { cursor = nil }
        defer { if request == generation { loading = false } }
        do {
            let page = try await session.filteredItems(tag: tag?.name, listID: list?.id, query: term, cursor: cursor)
            guard request == generation, term == query, !Task.isCancelled else { return }
            let seen = Set(rows.map(\.id))
            rows = more ? rows + page.items.filter { !seen.contains($0.id) } : page.items
            loadedQuery = term
            cursor = page.nextCursor
        } catch {
            guard request == generation, term == query, !Task.isCancelled else { return }
            failure = (error as? LinkshelfAPIError)?.localizedMessage ?? "一覧を読み込めませんでした。"
        }
    }
}
