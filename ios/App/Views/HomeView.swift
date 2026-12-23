import LinkshelfCore
import SwiftUI
import UIKit

@MainActor
struct HomeView: View {
    @Bindable var session: SessionStore

    @State private var filter: HomeFilter = .all
    @State private var searchText = ""

    private var tagCounts: [String: Int] {
        Dictionary(uniqueKeysWithValues: session.tags.map { ($0.name, $0.count) })
    }

    private var displayedItems: [ItemSummary] {
        if session.isDemoMode {
            return session.items.filter { item in
                guard filter.matches(item) else { return false }
                let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                if query.isEmpty { return true }
                return item.displayTitle.localizedCaseInsensitiveContains(query)
                    || (item.hook?.localizedCaseInsensitiveContains(query) ?? false)
                    || item.tags.contains(where: { $0.name.localizedCaseInsensitiveContains(query) })
            }
        }
        return session.items
    }

    private var sections: [DateSection] {
        DateSectionFormatter.groupByDay(displayedItems)
    }

    var body: some View {
        NavigationStack {
            List {
                if session.isDemoMode {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkles")
                                .foregroundStyle(Color.accentColor)
                            Text("デモデータ表示中（設定からログイン画面へ戻れます）")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Section {
                    Picker("絞り込み", selection: $filter) {
                        ForEach(HomeFilter.allCases, id: \.self) { option in
                            Text(option.title).tag(option)
                        }
                    }
                    .pickerStyle(.segmented)
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)
                }

                if let error = session.loadErrorMessage {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.red)
                            Button("再読み込み") {
                                Task {
                                    await session.refreshAll(filter: filter, query: searchText)
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 4)
                    }
                }

                if session.isLoading && sections.isEmpty {
                    Section {
                        HStack {
                            Spacer()
                            ProgressView("読み込み中…")
                            Spacer()
                        }
                        .padding(.vertical, 24)
                    }
                    .listRowBackground(Color.clear)
                } else if sections.isEmpty {
                    ContentUnavailableView(
                        emptyTitle,
                        systemImage: "bookmark",
                        description: Text(emptyDescription)
                    )
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(sections) { section in
                        Section(section.title) {
                            ForEach(section.items) { item in
                                LibraryRow(session: session, item: item, tagCounts: tagCounts)
                                    .onAppear {
                                        Task { await session.loadMoreIfNeeded(currentItemID: item.id) }
                                    }
                            }
                        }
                    }

                    if session.isLoadingMore {
                        Section {
                            HStack {
                                Spacer()
                                ProgressView()
                                Spacer()
                            }
                        }
                        .listRowBackground(Color.clear)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("ホーム")
            .searchable(text: $searchText, prompt: "タイトル・タグを検索")
            .onSubmit(of: .search) {
                Task {
                    await session.reloadItems(filter: filter, query: searchText)
                }
            }
            .onChange(of: searchText) { _, newValue in
                if !session.isDemoMode && newValue.isEmpty {
                    Task {
                        await session.reloadItems(filter: filter, query: "")
                    }
                }
            }
            .refreshable {
                HapticEngine.shared.impactMedium(enabled: session.preferences.hapticsEnabled)
                await session.refreshAll(filter: filter, query: searchText)
            }
            .onChange(of: filter) { _, newFilter in
                HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                Task {
                    await session.reloadItems(filter: newFilter, query: searchText)
                }
            }
            .task {
                await session.loadInitialIfNeeded(filter: filter, query: searchText)
            }
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .all: return "アイテムはまだありません"
        case .unread: return "未読のアイテムはありません"
        case .favorites: return "お気に入りのアイテムはありません"
        }
    }

    private var emptyDescription: String {
        if session.isDemoMode {
            return "フィルタを切り替えるか、設定からデモデータをリセットできます。"
        }
        return "下に引っ張って再読み込みするか、別の絞り込みを選んでください。"
    }
}

private struct ItemRowCard: View {
    let item: ItemSummary
    let visibleTags: [ItemTagRef]

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if !item.read {
                        Circle()
                            .fill(Color.accentColor)
                            .frame(width: 8, height: 8)
                            .accessibilityLabel("未読")
                    }
                    Text(item.displayTitle)
                        .font(.headline)
                        .foregroundStyle(item.isAwaitingFirstSummary ? .secondary : .primary)
                        .lineLimit(2)
                }

                if let hook = item.hook, !hook.isEmpty {
                    HStack(alignment: .top, spacing: 4) {
                        Text("→")
                            .foregroundStyle(Color.accentColor)
                        Text(hook)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    .font(.subheadline)
                }

                HStack(spacing: 6) {
                    Text(item.kind.badgeLabel)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.secondary.opacity(0.14), in: Capsule())

                    Text(item.sourceSubtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    if item.favorite {
                        Image(systemName: "star.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                            .accessibilityLabel("お気に入り")
                    }

                    if item.isAwaitingFirstSummary {
                        Text("要約待ち")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.orange.opacity(0.16), in: Capsule())
                            .foregroundStyle(.orange)
                    }

                    if item.hasUnreadAddenda {
                        Text("追記あり")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.accentColor.opacity(0.15), in: Capsule())
                            .foregroundStyle(Color.accentColor)
                    }

                    Spacer(minLength: 4)

                    ForEach(visibleTags) { tag in
                        Text("#\(tag.name)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }

            if let thumbnail = item.thumbnail, let url = URL(string: thumbnail) {
                AsyncImage(url: url) { phase in
                    if case let .success(image) = phase {
                        image
                            .resizable()
                            .scaledToFill()
                            .frame(width: 64, height: 64)
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }
}

@MainActor
struct ListsView: View {
    @Bindable var session: SessionStore

    var body: some View {
        NavigationStack {
            Group {
                if session.lists.isEmpty && !session.isLoading {
                    ContentUnavailableView(
                        "リストはまだありません",
                        systemImage: "folder",
                        description: Text("Web または今後追加予定の画面からリストを作成できます。")
                    )
                } else {
                    List(session.lists) { list in
                        NavigationLink {
                            FilteredItemsView(session: session, list: list)
                        } label: {
                            HStack(spacing: 12) {
                                Text(list.icon)
                                    .font(.title2)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(list.name)
                                        .font(.headline)
                                    if !list.description.isEmpty {
                                        Text(list.description)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer()
                                Text("\(list.count)")
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                }
            }
            .navigationTitle("リスト")
            .refreshable {
                HapticEngine.shared.impactMedium(enabled: session.preferences.hapticsEnabled)
                await session.refreshCounts()
            }
        }
    }
}

@MainActor
struct TagsView: View {
    @Bindable var session: SessionStore
    @State private var query = ""
    @State private var byName = false

    private var tags: [TagSummary] {
        session.tags.filter { query.isEmpty || $0.name.localizedStandardContains(query) }
            .sorted {
                if !byName && $0.count != $1.count { return $0.count > $1.count }
                return $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
    }

    var body: some View {
        NavigationStack {
            List(tags) { tag in
                NavigationLink {
                    FilteredItemsView(session: session, tag: tag)
                } label: {
                    HStack {
                        Text("#\(tag.name)")
                        Spacer()
                        Text("\(tag.count)").monospacedDigit().foregroundStyle(.secondary)
                    }
                }
            }
            .overlay {
                if tags.isEmpty && !session.isLoading {
                    ContentUnavailableView(query.isEmpty ? "タグはまだありません" : "該当するタグはありません",
                                           systemImage: "tag")
                }
            }
            .navigationTitle("タグ")
            .searchable(text: $query, prompt: "タグ名で検索")
            .toolbar {
                Menu {
                    Picker("並び順", selection: $byName) {
                        Text("件数順").tag(false)
                        Text("名前順").tag(true)
                    }
                } label: {
                    Label(byName ? "名前順" : "件数順", systemImage: "arrow.up.arrow.down")
                }
            }
            .onChange(of: byName) {
                HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
            }
            .refreshable {
                HapticEngine.shared.impactMedium(enabled: session.preferences.hapticsEnabled)
                await session.refreshCounts()
            }
        }
    }
}

extension URL {
    static func webLink(_ raw: String) -> URL? {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.host?.isEmpty == false else { return nil }
        return url
    }
}

@MainActor
struct LibraryRow: View {
    let session: SessionStore
    let item: ItemSummary
    let tagCounts: [String: Int]
    var update: (ItemSummary) -> Void = { _ in }
    @State private var busy = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationLink {
            ItemDetailView(session: session, itemID: item.id)
        } label: {
            ItemRowCard(item: item, visibleTags: DateSectionFormatter.visibleTags(for: item.tags, counts: tagCounts))
        }
        .accessibilityIdentifier("item-\(item.id)")
        .swipeActions(edge: .leading) { readButton.tint(.blue) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) { favoriteButton.tint(.orange) }
        .contextMenu {
            Button("URL をコピー", systemImage: "doc.on.doc") {
                UIPasteboard.general.string = item.canonicalURL
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            }
            if let url = URL.webLink(item.canonicalURL) {
                Button("元ページを開く", systemImage: "arrow.up.right.square") { openURL(url) }
            }
            favoriteButton
            readButton
        }
    }

    private var favoriteButton: some View {
        Button(item.favorite ? "お気に入りを解除" : "お気に入りに追加", systemImage: item.favorite ? "star.slash" : "star") {
            change(favorite: true)
        }.disabled(busy)
    }

    private var readButton: some View {
        Button(item.read ? "未読にする" : "既読にする", systemImage: item.read ? "envelope.badge" : "checkmark.circle") {
            change(favorite: false)
        }.disabled(busy)
    }

    private func change(favorite: Bool) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                var updated = item
                if favorite {
                    updated.favorite = try await session.setFavorite(!item.favorite, id: item.id)
                } else {
                    HapticEngine.shared.impactMedium(enabled: session.preferences.hapticsEnabled)
                    let watermark = !item.read && item.hasUnreadAddenda
                        ? try await session.detail(for: item.id).addendaWatermark : nil
                    try await session.setRead(!item.read, id: item.id, watermark: watermark)
                    if watermark != nil { updated.hasUnreadAddenda = false }
                    updated.read = !item.read && !updated.hasUnreadAddenda
                }
                update(updated)
            } catch {
                HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
            }
        }
    }
}
