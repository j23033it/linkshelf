import LinkshelfCore
import SwiftUI

@MainActor
struct FilteredItemsView: View {
    let session: SessionStore
    private let tag: TagSummary?
    private let list: ListSummary?
    @Environment(\.dismiss) private var dismiss
    @State private var editing = false
    @State private var deleted = false
    private var failed: Bool { list == nil && tag == nil }
    private var currentList: ListSummary? { session.lists.first { $0.id == list?.id } ?? list }

    init(failedItemsFor session: SessionStore) {
        self.session = session
        tag = nil
        list = nil
    }

    @State private var query = ""
    @State private var rows: [ItemSummary] = []
    @State private var cardRevision = 0
    @State private var cursor: String?
    @State private var loading = false
    @State private var failure: String?
    @State private var generation = 0
    private struct Criteria: Equatable {
        let query: String
        let order: ItemOrder
    }
    private var criteria: Criteria {
        Criteria(query: query, order: failed ? .newest : session.preferences.itemOrder)
    }
    @State private var loadedCriteria: Criteria?
    @State private var loadedRevision = 0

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
        guard let list = currentList else { return "失敗したアイテム" }
        let count = session.lists.first { $0.id == list.id }?.count ?? 0
        return "\(list.icon) \(list.name)（\(count)件）"
    }

    var body: some View {
        let counts = Dictionary(uniqueKeysWithValues: session.tags.map { ($0.name, $0.count) })
        List {
            if failed && !rows.isEmpty {
                Text("記事を開いてメニューから「再要約」できます。本文未取得のアイテムは再要約できません。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(DateSectionFormatter.groupByDay(rows.map { session.cardChanges.applying(to: $0, since: cardRevision) })) { section in
                Section(section.title) {
                    ForEach(section.items) { item in
                        LibraryRow(session: session, item: item, tagCounts: counts, removesRowOnArchive: false) { updated in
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
                ContentUnavailableView(failed ? "失敗したアイテムはありません。" : "アイテムはありません", systemImage: "bookmark")
            }
        }
        .id(criteria.order)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(ItemSearch(enabled: !failed, query: $query))
        .toolbar {
            if !failed { ItemOrderMenu(session: session) }
            if list != nil {
                Button("リストを編集", systemImage: "ellipsis.circle") { editing = true }
            }
        }
        .sheet(isPresented: $editing, onDismiss: { if deleted { dismiss() } }) {
            ListEditorSheetView(session: session, list: currentList) { deleted = true }
        }
        .task(id: criteria) {
            if loadedCriteria != criteria {
                generation += 1
                loading = false
                loadedCriteria = nil
                rows = []
                cursor = nil
                failure = nil
            }
            if !query.isEmpty {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            }
            if loadedCriteria != criteria || loadedRevision != session.classificationRevision || failed { await load() }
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
        if more && (loadedCriteria != criteria || loading || cursor == nil || (expected != nil && expected != cursor)) { return }
        generation += 1
        let request = generation
        let requested = criteria
        let snapshot = session.cardChanges.revision
        loading = true
        failure = nil
        if !more { cursor = nil }
        defer { if request == generation { loading = false } }
        do {
            let page: ItemsPageResponse
            if failed {
                page = try await session.fetchFailedItems(cursor: cursor)
            } else {
                page = try await session.filteredItems(tag: tag?.name, listID: list?.id, query: requested.query, cursor: cursor)
            }
            guard request == generation, requested == criteria, !Task.isCancelled else { return }
            if !more { cardRevision = snapshot }
            let seen = Set(rows.map(\.id))
            rows = more ? rows + page.items.filter { !seen.contains($0.id) } : page.items
            rows.removeAll { session.deletedItemIDs.contains($0.id) }
            loadedRevision = session.classificationRevision
            loadedCriteria = requested
            cursor = page.nextCursor
        } catch {
            guard request == generation, requested == criteria, !Task.isCancelled else { return }
            failure = (error as? LinkshelfAPIError)?.localizedMessage ?? "一覧を読み込めませんでした。"
        }
    }
}

private struct ItemSearch: ViewModifier {
    let enabled: Bool
    @Binding var query: String

    func body(content: Content) -> some View {
        if enabled { content.searchable(text: $query, prompt: "アイテムを検索") }
        else { content }
    }
}
