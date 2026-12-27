import LinkshelfCore
import SwiftUI
import UIKit

@MainActor
struct HomeView: View {
    @Bindable var session: SessionStore
    @Environment(\.scenePhase) private var scenePhase

    @State private var filter: HomeFilter = .all
    @State private var saving = false
    @State private var prefillSaveURL = ""
    @State private var autoSavePrefilled = false
    @State private var pendingID: String?
    @State private var destinationID: String?
    @State private var confirmResume = false
    @State private var resume = SheetAction()
    @State private var searchText = ""

    private var tagCounts: [String: Int] {
        Dictionary(uniqueKeysWithValues: session.tags.map { ($0.name, $0.count) })
    }

    private var displayedItems: [ItemSummary] {
        if session.isDemoMode {
            return session.items.filter { item in
                let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                if query.isEmpty { return filter.matches(item) }
                return item.displayTitle.localizedCaseInsensitiveContains(query)
                    || (item.hook?.localizedCaseInsensitiveContains(query) ?? false)
                    || item.tags.contains(where: { $0.name.localizedCaseInsensitiveContains(query) })
            }
        }
        return session.items
    }

    private var removesRowOnArchive: Bool {
        session.isDemoMode
            ? filter != .favorites && searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            : session.hidesArchived
    }

    private var sections: [DateSection] {
        DateSectionFormatter.groupByDay(displayedItems)
    }

    var body: some View {
        NavigationStack {
            List {
                if session.showOldestSaveNotice {
                    Text("保存しました。古い順では一覧の最後に表示されます。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                notices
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

                if filter == .all, searchText.isEmpty, let item = session.resurfacedItem {
                    resurfaceSection(item)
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
                                LibraryRow(session: session, item: item, tagCounts: tagCounts,
                                           removesRowOnArchive: removesRowOnArchive)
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
            .id(session.preferences.itemOrder)
            .onDisappear { session.showOldestSaveNotice = false }
            .listStyle(.insetGrouped)
            .navigationTitle("ホーム")
            .toolbar {
                ItemOrderMenu(session: session)
                Button("URL を保存", systemImage: "plus") {
                    prefillSaveURL = ""
                    autoSavePrefilled = false
                    saving = true
                }
                    .accessibilityIdentifier("save-url-button")
            }
            .sheet(isPresented: $saving, onDismiss: {
                prefillSaveURL = ""
                autoSavePrefilled = false
                destinationID = pendingID
                pendingID = nil
            }) {
                SaveURLSheetView(
                    session: session,
                    initialURL: prefillSaveURL,
                    autoSave: autoSavePrefilled
                ) { pendingID = $0 }
                    .id("\(prefillSaveURL)|\(autoSavePrefilled)")
            }
            .navigationDestination(item: $destinationID) { id in
                ItemDetailView(session: session, itemID: id, dismissOnArchive: removesRowOnArchive)
            }
            .onChange(of: session.pendingSharedInput, initial: true) { _, input in
                guard let input, !input.isEmpty else { return }
                prefillSaveURL = input
                autoSavePrefilled = true
                session.pendingSharedInput = nil
                saving = true
            }
            .onChange(of: session.pendingOpenItemID, initial: true) { _, itemID in
                guard let itemID, !itemID.isEmpty else { return }
                session.pendingOpenItemID = nil
                destinationID = itemID
            }
            .onChange(of: scenePhase) { _, phase in
                guard phase == .active, session.isSignedIn else { return }
                if SharedSessionStore.consumeShareSavedTimestamp() != nil {
                    session.showOldestSaveNotice = session.preferences.itemOrder == .oldest
                    Task {
                        await session.refreshAll(filter: filter, query: searchText)
                    }
                } else {
                    session.refreshResurfaceIfNeeded()
                }
            }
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
                session.showOldestSaveNotice = false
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

    private func resurfaceSection(_ item: ItemSummary) -> some View {
        Section {
            Button {
                destinationID = item.id
            } label: {
                ItemRowCard(item: item, paused: session.usageStatus?.aiPaused == true,
                            visibleTags: DateSectionFormatter.visibleTags(for: item.tags, counts: tagCounts))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("resurface-card")
        } header: {
            HStack {
                Text("しばらく読んでいない記事")
                Spacer()
                Button {
                    HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                    session.hideResurface()
                } label: {
                    Image(systemName: "xmark").padding(6)
                }
                .accessibilityLabel("今日は表示しない")
            }
        }
    }

    @ViewBuilder
    private var notices: some View {
        if let usage = session.usageStatus, usage.aiPaused {
            Section {
                Label("AI 処理を停止しています。設定で使用量を確認してください。", systemImage: "pause.circle")
                    .foregroundStyle(.orange)
                if let reason = usage.pauseReason { Text(ErrorStrings.japaneseAIError(reason)).font(.footnote) }
                Button("再開") { confirmResume = true }
                    .disabled(resume.busy)
                    .confirmationDialog("AI 処理を再開しますか？ AI の呼び出し費用が発生します。",
                                        isPresented: $confirmResume, titleVisibility: .visible) {
                        Button("再開") {
                            resume.run(session) {
                                try await session.resumeAI()
                                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
                            }
                        }
                    }
                if let failure = resume.failure { Text(failure).foregroundStyle(.red) }
            }
        }
        if session.usageStatus?.dailyLimitReached == true {
            Text("今日の処理件数が上限に達しました。続きは明日処理します。")
        }
        if session.failedItemsCount > 0 {
            NavigationLink {
                FailedItemsView(session: session)
            } label: {
                VStack(alignment: .leading) {
                    Text("要約や本文取得に失敗したアイテムが \(session.failedItemsCount) 件あります。")
                    Text("一覧を見る").foregroundStyle(Color.accentColor)
                }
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

struct ItemRowCard: View {
    let item: ItemSummary
    let paused: Bool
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

                    if item.archived {
                        Text("アーカイブ済み")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.12), in: Capsule())
                            .fixedSize()
                    }

                    if item.favorite {
                        Image(systemName: "star.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                            .accessibilityLabel("お気に入り")
                    }

                    if item.fetchStatus == .failed || item.status == .failed {
                        Text(item.fetchStatus == .failed ? "本文未取得" : "要約失敗").font(.caption2).foregroundStyle(.red)
                    } else if item.isAwaitingFirstSummary {
                        Text(paused ? "停止中" : "要約待ち")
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
    @State private var creating = false
    @State private var editing: ListSummary?
    @Bindable var session: SessionStore

    var body: some View {
        NavigationStack {
            Group {
                if session.lists.isEmpty && !session.isLoading {
                    ContentUnavailableView(
                        "リストはまだありません",
                        systemImage: "folder",
                        description: Text("右上の＋からリストを作成できます。")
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
                        .swipeActions(allowsFullSwipe: false) {
                            Button("編集", systemImage: "pencil") { editing = list }.tint(.blue)
                        }
                    }
                }
            }
            .navigationTitle("リスト")
            .toolbar { Button("新しいリスト", systemImage: "plus") { creating = true } }
            .sheet(isPresented: $creating) { ListEditorSheetView(session: session) }
            .sheet(item: $editing) { ListEditorSheetView(session: session, list: $0) }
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
    @State private var confirmSuggestions = false
    @State private var suggestions: TagSuggestionsResponse?
    @State private var suggest = SheetAction()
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
            .safeAreaInset(edge: .top) {
                VStack {
                    Button("似たタグをまとめる", systemImage: "sparkles") { confirmSuggestions = true }
                        .disabled(suggest.busy)
                        .confirmationDialog("似たタグの統合候補を探しますか？",
                                            isPresented: $confirmSuggestions, titleVisibility: .visible) {
                            Button("候補を探す") {
                                suggest.run(session) { suggestions = try await session.suggestTags() }
                            }
                        } message: {
                            Text(session.isDemoMode ? "デモでは AI API を呼び出しません。" : "AI を 1 回呼び出すため、費用が発生します。")
                        }
                    if suggest.busy { ProgressView() }
                    if let failure = suggest.failure { Text(failure).foregroundStyle(.red).font(.footnote) }
                }.padding(8)
            }
            .sheet(isPresented: Binding(get: { suggestions != nil }, set: { if !$0 { suggestions = nil } })) {
                if let suggestions { TagSuggestionsSheetView(session: session, suggestions: suggestions) }
            }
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
    let removesRowOnArchive: Bool
    var update: (ItemSummary) -> Void = { _ in }
    @State private var busy = false
    @State private var confirmDelete = false
    @State private var operationError: String?
    @Environment(\.openURL) private var openURL

    var body: some View {
        SwipeableRow(favorite: item.favorite, archived: item.archived,
                     removesRowOnArchive: removesRowOnArchive, disabled: busy,
                     haptics: session.preferences.hapticsEnabled,
                     onFavorite: { change(favorite: true) }, onArchive: toggleArchive) {
            NavigationLink {
                ItemDetailView(session: session, itemID: item.id, dismissOnArchive: removesRowOnArchive, sourceCard: item)
            } label: {
                ItemRowCard(item: item, paused: session.usageStatus?.aiPaused == true,
                            visibleTags: DateSectionFormatter.visibleTags(for: item.tags, counts: tagCounts))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
            }
            .accessibilityIdentifier("item-\(item.id)")
        }
        .listRowInsets(EdgeInsets())
        .contextMenu {
            Button("URL をコピー", systemImage: "doc.on.doc") {
                UIPasteboard.general.string = item.canonicalURL
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            }
            if let url = URL.webLink(item.canonicalURL) {
                Button("元ページを開く", systemImage: "arrow.up.right.square") { openURL(url) }
            }
            favoriteButton
            Button(item.archived ? "ホームに戻す" : "アーカイブ",
                   systemImage: item.archived ? "tray.and.arrow.up" : "archivebox") {
                Task { await toggleArchive() }
            }.disabled(busy)
            readButton
            Divider()
            Button("削除", systemImage: "trash", role: .destructive) { confirmDelete = true }
                .disabled(busy)
        }
        .confirmationDialog("このアイテムを削除しますか？", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("削除", role: .destructive) { deleteItem() }
        } message: { Text("すべてのリストとタグからも消え、元に戻せません。") }
        .alert("操作できませんでした", isPresented: Binding(
            get: { operationError != nil }, set: { if !$0 { operationError = nil } }
        )) {
            Button("閉じる", role: .cancel) {}
        } message: { Text(operationError ?? "") }
    }

    private func toggleArchive() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let revision = session.cardChanges.revision
        do {
            try await session.setArchived(!item.archived, id: item.id, source: item, wasUnread: !item.read)
            update(session.cardChanges.applying(to: item, since: revision))
        } catch {
            HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
            operationError = (error as? LinkshelfAPIError)?.localizedMessage ?? "時間をおいて再度お試しください。"
        }
    }

    private func deleteItem() {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await session.deleteItem(item.id)
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            } catch {
                HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
                operationError = (error as? LinkshelfAPIError)?.localizedMessage ?? "時間をおいて再度お試しください。"
            }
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

@MainActor
struct ItemOrderMenu: View {
    let session: SessionStore

    var body: some View {
        Menu {
            Picker("並び順", selection: Binding(
                get: { session.preferences.itemOrder },
                set: { order in
                    Task {
                        guard order != session.preferences.itemOrder else { return }
                        HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                        await session.changeOrder(order)
                    }
                }
            )) {
                ForEach(ItemOrder.allCases, id: \.self) { order in
                    Text(order.title).tag(order)
                }
            }
        } label: {
            Image(systemName: "arrow.up.arrow.down")
        }
        .accessibilityLabel("並び順")
        .accessibilityValue(session.preferences.itemOrder.title)
        .accessibilityIdentifier("item-order-menu")
    }
}
