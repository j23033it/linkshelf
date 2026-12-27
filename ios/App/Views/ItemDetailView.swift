import LinkshelfCore
import SafariServices
import SwiftUI

@MainActor
struct ItemDetailView: View {
    let session: SessionStore
    let itemID: String
    var dismissOnArchive = false
    var sourceCard: ItemSummary? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var detail: ItemDetail?
    @State private var related: [ItemSummary] = []
    @State private var relatedRevision = 0
    @State private var relatedSession: Int?
    @State private var archived = false
    @State private var favorite = false
    @State private var read = false
    @State private var busy = false
    @State private var showSafari = false
    @State private var editingClassification = false
    @State private var confirmDelete = false
    @State private var confirmSummary = false
    @State private var requested = false
    @State private var failure: String?
    @State private var message: String?

    private var haptics: Bool { session.preferences.hapticsEnabled }

    var body: some View {
        Group {
            if let detail {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        header(detail)
                        warnings(detail)
                        summary(detail)
                        references(detail)
                        if let text = detail.contentText, !text.isEmpty {
                            Divider()
                            DisclosureGroup("取得した本文") {
                                Text(verbatim: text).frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.top, 8).textSelection(.enabled)
                            }
                        }
                        relatedSection
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                }
                .safeAreaInset(edge: .bottom) { openBar(detail) }
                .toolbar { ToolbarItemGroup(placement: .topBarTrailing) { actions(detail) } }
                .sheet(isPresented: $editingClassification) {
                    ClassificationEditSheetView(session: session, item: detail) {
                        perform { self.detail = try await session.detail(for: detail.id) }
                    }
                }
                .confirmationDialog("このアイテムを削除しますか？", isPresented: $confirmDelete, titleVisibility: .visible) {
                    Button("削除", role: .destructive) {
                        perform {
                            try await session.deleteItem(detail.id)
                            HapticEngine.shared.success(enabled: haptics)
                            dismiss()
                        }
                    }
                } message: { Text("すべてのリストとタグからも消え、元に戻せません。") }
                .confirmationDialog("再要約しますか？", isPresented: $confirmSummary, titleVisibility: .visible) {
                    Button("再要約") {
                        perform {
                            try await session.resummarizeItem(detail.id)
                            requested = true
                            HapticEngine.shared.success(enabled: haptics)
                        }
                    }
                } message: {
                    Text(session.isDemoMode ? "デモでは AI API を呼び出しません。" : "AI API を使用するため、費用が発生する場合があります。")
                }
            } else if let failure {
                ContentUnavailableView {
                    Label("詳細を開けませんでした", systemImage: "exclamationmark.triangle")
                } description: { Text(failure) } actions: {
                    Button("再読み込み") { Task { await load() } }
                }
            } else {
                ProgressView("読み込み中…")
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { session.activeDetailCount += 1 }
        .onDisappear { session.activeDetailCount = max(0, session.activeDetailCount - 1) }
        .task { if detail == nil { await load() } }
        .onChange(of: session.cardChanges.revision) { previous, _ in
            guard let detail else { return }
            if let value = session.cardChanges.archiveChange(for: detail.id, since: previous) { archived = value }
            if let value = session.cardChanges.readChange(for: detail.id, since: previous) { read = value }
        }
        .alert("操作できませんでした", isPresented: Binding(
            get: { message != nil }, set: { if !$0 { message = nil } }
        )) {
            Button("閉じる", role: .cancel) {}
        } message: { Text(message ?? "") }
    }

    @ViewBuilder
    private func actions(_ item: ItemDetail) -> some View {
        Button {
            perform { favorite = try await session.setFavorite(!favorite, id: item.id) }
        } label: { Image(systemName: favorite ? "star.fill" : "star") }
        .accessibilityLabel(favorite ? "お気に入りを解除" : "お気に入りに追加")
        .disabled(busy)
        archiveButton(item)
            .labelStyle(.iconOnly)
        Menu {
            archiveButton(item)
            Button("未読にする", systemImage: "envelope.badge") {
                perform {
                    try await session.setRead(false, id: item.id)
                    read = false
                }
            }.disabled(!read)
            Button("タグ・リストを修正", systemImage: "tag") { editingClassification = true }
            Button("再要約", systemImage: "sparkles") { confirmSummary = true }.disabled(requested || item.fetchStatus != .done)
            Button("削除", systemImage: "trash", role: .destructive) { confirmDelete = true }
        } label: { Label("その他", systemImage: "ellipsis.circle") }
        .disabled(busy)
    }

    @ViewBuilder
    private func header(_ item: ItemDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(item.kind.badgeLabel).bold().padding(.horizontal, 8).padding(.vertical, 3)
                    .background(.quaternary, in: Capsule())
                Text(item.author ?? item.siteName ?? URL.webLink(item.canonicalURL)?.host ?? "")
            }
            HStack {
                if let date = item.publishedAtMs { Text("公開 \(dateText(date))") }
                Text("保存 \(dateText(item.createdAtMs))")
            }
        }.font(.caption).foregroundStyle(.secondary)
        Text(item.titleSummary ?? item.sourceTitle ?? item.canonicalURL).font(.title2.bold())
        if !item.tags.isEmpty || !item.lists.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach(item.tags) { ref in
                        NavigationLink {
                            FilteredItemsView(session: session, tag: TagSummary(id: ref.id, name: ref.name, count: 0))
                        } label: { Text("#\(ref.name)") }
                    }
                    ForEach(item.lists) { ref in
                        NavigationLink {
                            FilteredItemsView(session: session, list: ListSummary(
                                id: ref.id, name: ref.name, icon: ref.icon, description: "", count: 0
                            ))
                        } label: { Text("\(ref.icon) \(ref.name)") }
                    }
                }
                .buttonStyle(.bordered).buttonBorderShape(.capsule).font(.subheadline)
                .simultaneousGesture(TapGesture().onEnded {
                    HapticEngine.shared.impactLight(enabled: haptics)
                })
            }
        }
        link(item.url, label: item.url)
    }

    @ViewBuilder
    private func warnings(_ item: ItemDetail) -> some View {
        if item.threadPartial { warning("スレッドの一部のみの可能性あり") }
        if item.fetchStatus == .failed {
            warning("本文未取得　" + ErrorStrings.japaneseFetchError(item.fetchError))
        } else if item.fetchStatus != .done {
            Text("本文の取得待ち").foregroundStyle(.secondary)
        } else if let code = item.fetchError {
            warning(ErrorStrings.japaneseFetchError(code))
        }
        if requested {
            Label("再要約を受け付けました", systemImage: "checkmark.circle")
        } else if item.status == .failed {
            warning(ErrorStrings.japaneseAIError(item.error))
        } else if item.status != .done {
            Text("要約待ち").foregroundStyle(.secondary)
        }
    }

    private func warning(_ text: String) -> some View {
        Label(text, systemImage: "exclamationmark.triangle").font(.callout).padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder
    private func summary(_ item: ItemDetail) -> some View {
        if let summary = item.detailSummary {
            if !summary.points.isEmpty {
                Text("要点").font(.headline)
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(summary.points.indices, id: \.self) { index in
                        HStack(alignment: .firstTextBaseline) {
                            Text("•").foregroundStyle(Color.accentColor)
                            Text(verbatim: summary.points[index])
                        }
                    }
                }
            }
            Text("要約").font(.headline)
            Text(verbatim: summary.summary).lineSpacing(5).textSelection(.enabled)
        }
        if !item.addenda.isEmpty {
            Text("追記").font(.headline)
            ForEach(item.addenda) { note in
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("\(note.author ?? "投稿者不明") の投稿").bold()
                        if note.unread {
                            Text("新着").font(.caption.bold()).foregroundStyle(Color.accentColor)
                                .padding(5).background(Color.accentColor.opacity(0.12), in: Capsule())
                        }
                    }
                    Text(verbatim: note.text)
                    HStack {
                        link(note.sourceURL, label: "元ポストを開く")
                        Text(dateText(note.createdAtMs)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func references(_ item: ItemDetail) -> some View {
        if !item.quotedContent.isEmpty {
            Text("引用元").font(.headline)
            ForEach(item.quotedContent, id: \.postID) { quote in
                VStack(alignment: .leading, spacing: 8) {
                    Text(quote.author?.name ?? quote.author?.screenName ?? "投稿者不明").bold()
                    Text(verbatim: quote.text)
                    link(quote.url, label: "元ポストを開く")
                }
            }
        }
        if !item.linkedContent.isEmpty {
            Text("リンク先").font(.headline)
            ForEach(item.linkedContent.indices, id: \.self) { index in
                let page = item.linkedContent[index]
                VStack(alignment: .leading, spacing: 6) {
                    if let title = page.title { Text(verbatim: title).bold() }
                    if let site = page.site { Text(verbatim: site).foregroundStyle(.secondary) }
                    link(page.url, label: page.url)
                }
            }
        }
    }

    @ViewBuilder
    private func link(_ raw: String, label: String) -> some View {
        if let url = URL.webLink(raw) {
            Link(destination: url) { Text(verbatim: label).font(.footnote).lineLimit(2) }
        }
    }

    @ViewBuilder
    private func openBar(_ item: ItemDetail) -> some View {
        let isX = item.kind == .x
        if let url = URL.webLink(isX ? item.canonicalURL : item.url) {
            Button {
                if isX { openURL(url) } else { showSafari = true }
            } label: {
                Label(isX ? "X アプリで開く" : "ブラウザで開く", systemImage: "arrow.up.right.square")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large).padding().background(.bar)
            .sheet(isPresented: $showSafari) { SafariSheetView(url: url).ignoresSafeArea() }
        }
    }

    private func dateText(_ ms: Int64) -> String {
        Date(timeIntervalSince1970: Double(ms) / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    @ViewBuilder
    private var relatedSection: some View {
        let cards = related.filter { !session.deletedItemIDs.contains($0.id) }
        if relatedSession == session.sessionGeneration, !cards.isEmpty {
            let counts = Dictionary(uniqueKeysWithValues: session.tags.map { ($0.name, $0.count) })
            Divider()
            Text("関連記事").font(.headline)
            ForEach(cards) { card in
                NavigationLink {
                    ItemDetailView(session: session, itemID: card.id,
                                   sourceCard: session.cardChanges.applying(to: card, since: relatedRevision))
                } label: {
                    ItemRowCard(item: session.cardChanges.applying(to: card, since: relatedRevision),
                                paused: session.usageStatus?.aiPaused == true,
                                visibleTags: DateSectionFormatter.visibleTags(for: card.tags, counts: counts))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("related-\(card.id)")
            }
        }
    }

    private func archiveButton(_ item: ItemDetail) -> some View {
        Button(archived ? "ホームに戻す" : "アーカイブ",
               systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
            perform {
                var source = sourceCard?.id == item.id ? sourceCard : nil
                source?.read = read
                source?.favorite = favorite
                if read { source?.hasUnreadAddenda = false }
                archived = try await session.setArchived(!archived, id: item.id, source: source, wasUnread: !read)
                if archived {
                    read = true
                    if dismissOnArchive { dismiss() }
                }
            }
        }.disabled(busy)
    }

    private func load() async {
        failure = nil
        do {
            let generation = session.sessionGeneration
            let item = try await session.detail(for: itemID)
            guard generation == session.sessionGeneration, !Task.isCancelled, detail == nil else { return }
            if itemID != item.id { session.openedArticle(itemID) }
            session.openedArticle(item.id)
            relatedSession = generation
            Task {
                let snapshot = session.cardChanges.revision
                guard generation == session.sessionGeneration,
                      let cards = try? await session.relatedItems(for: item.id),
                      generation == session.sessionGeneration else { return }
                relatedRevision = snapshot
                related = Array(cards.prefix(3))
            }
            detail = item
            archived = item.archivedAtMs != nil
            favorite = item.favoritedAtMs != nil
            read = item.readAtMs != nil
            // Keep the original addenda snapshot and never auto-read again on return from a chip.
            busy = true
            defer { busy = false }
            do {
                try await session.setRead(true, id: item.id, watermark: item.addendaWatermark)
                read = true
            } catch { /* Automatic read failures are silent. */ }
        } catch {
            failure = (error as? LinkshelfAPIError)?.localizedMessage ?? "詳細を読み込めませんでした。"
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await action()
            } catch {
                HapticEngine.shared.error(enabled: haptics)
                if let apiError = error as? LinkshelfAPIError, case let .serverError(409, code) = apiError {
                    message = ErrorStrings.japaneseAIError(code)
                } else {
                    message = (error as? LinkshelfAPIError)?.localizedMessage ?? "操作に失敗しました。"
                }
            }
        }
    }
}

private struct SafariSheetView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        SFSafariViewController(url: url)
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
