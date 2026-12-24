import LinkshelfCore
import Observation
import SwiftUI

@MainActor
@Observable
final class ShareExtensionViewModel {
    enum Phase: Equatable {
        case loadingInput
        case noURL
        case saving
        case saved(id: String, canonicalURL: String)
        case duplicate(id: String, canonicalURL: String)
        case needsLogin(hasAppGroup: Bool, expired: Bool)
        case failed(message: String)
    }

    var phase: Phase = .loadingInput
    var payload: SharePayload?
    var openAppUnavailable = false
    private var isSaving = false

    func start(with payload: SharePayload?) async {
        self.payload = payload
        guard let payload, payload.hasShareableURL else {
            phase = .noURL
            return
        }
        await save(payload)
    }

    func retry() async {
        guard let payload, payload.hasShareableURL else {
            phase = .noURL
            return
        }
        await save(payload)
    }

    private func save(_ payload: SharePayload) async {
        guard !isSaving else { return }
        guard let credentials = SharedSessionStore.load() else {
            phase = .needsLogin(hasAppGroup: SharedSessionStore.isContainerAvailable, expired: false)
            return
        }

        isSaving = true
        phase = .saving
        defer { isSaving = false }

        let baseURL = LinkshelfConfig.validateBaseURL(credentials.baseURL) ?? LinkshelfConfig.productionBaseURL
        let client = LinkshelfAPIClient(baseURL: baseURL)

        do {
            let response = try await client.saveSharedItem(token: credentials.token, payload: payload)
            if response.duplicate {
                HapticEngine.shared.warning(enabled: credentials.hapticsEnabled)
                phase = .duplicate(id: response.id, canonicalURL: response.canonicalURL)
            } else {
                SharedSessionStore.markShareSaved()
                HapticEngine.shared.success(enabled: credentials.hapticsEnabled)
                phase = .saved(id: response.id, canonicalURL: response.canonicalURL)
            }
        } catch LinkshelfAPIError.unauthorized {
            SharedSessionStore.clear()
            HapticEngine.shared.error(enabled: credentials.hapticsEnabled)
            phase = .needsLogin(hasAppGroup: true, expired: true)
        } catch let error as LinkshelfAPIError {
            HapticEngine.shared.error(enabled: credentials.hapticsEnabled)
            phase = .failed(message: error.localizedMessage)
        } catch {
            HapticEngine.shared.error(enabled: credentials.hapticsEnabled)
            phase = .failed(message: "保存に失敗しました。もう一度お試しください。")
        }
    }
}

@MainActor
struct ShareExtensionView: View {
    @Bindable var viewModel: ShareExtensionViewModel
    let onDismiss: () -> Void
    @Environment(\.openURL) private var openURL
    @State private var autoDismissTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    statusCard

                    if let displayURL = viewModel.payload?.displayURL {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("共有された URL")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text(displayURL)
                                .font(.footnote)
                                .foregroundStyle(.primary)
                                .lineLimit(4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(14)
                        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
                    }
                }
                .padding(20)
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("linkshelf に保存")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("閉じる") {
                        autoDismissTask?.cancel()
                        onDismiss()
                    }
                }
            }
        }
        .onChange(of: viewModel.phase) { _, newPhase in
            autoDismissTask?.cancel()
            if case .saved = newPhase {
                autoDismissTask = Task {
                    try? await Task.sleep(for: .seconds(1.1))
                    if !Task.isCancelled {
                        onDismiss()
                    }
                }
            }
        }
        .onDisappear {
            autoDismissTask?.cancel()
        }
    }

    @ViewBuilder
    private var statusCard: some View {
        switch viewModel.phase {
        case .loadingInput:
            cardContainer {
                ProgressView("共有内容を読み込み中…")
            }

        case .noURL:
            cardContainer {
                Image(systemName: "link.badge.plus")
                    .font(.largeTitle)
                    .foregroundStyle(.secondary)
                Text("保存できる URL が見つかりませんでした")
                    .font(.headline)
                    .multilineTextAlignment(.center)
                Text("Web ページや X ポストの URL を共有してください。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

        case .saving:
            cardContainer {
                ProgressView()
                    .controlSize(.large)
                Text("linkshelf に保存中…")
                    .font(.headline)
            }

        case let .saved(_, canonicalURL):
            cardContainer {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 44))
                    .foregroundStyle(.green)
                Text("保存しました")
                    .font(.headline)
                Text("本文取得と AI 要約をバックグラウンドで開始しました。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Text(canonicalURL)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Button("完了") {
                    autoDismissTask?.cancel()
                    onDismiss()
                }
                .buttonStyle(.borderedProminent)
            }

        case let .duplicate(id, _):
            cardContainer {
                Image(systemName: "bookmark.fill")
                    .font(.system(size: 40))
                    .foregroundStyle(Color.accentColor)
                Text("保存済みです")
                    .font(.headline)
                Text("この URL はすでに linkshelf に保存されています。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                HStack(spacing: 12) {
                    if let deepLink = LinkshelfConfig.makeItemDeepLink(itemID: id) {
                        Button("アプリで開く") {
                            openDeepLink(deepLink)
                        }
                        .buttonStyle(.bordered)
                    }
                    Button("閉じる") {
                        onDismiss()
                    }
                    .buttonStyle(.borderedProminent)
                }
            }

        case let .needsLogin(hasAppGroup, expired):
            cardContainer {
                Image(systemName: "person.crop.circle.badge.exclamationmark")
                    .font(.system(size: 40))
                    .foregroundStyle(.orange)
                Text(expired ? "ログインの有効期限が切れました" : hasAppGroup ? "ログインが必要です" : "アプリで保存します")
                    .font(.headline)
                Text(
                    hasAppGroup
                        ? "linkshelf アプリでログインすると、共有シートからそのまま保存できます。"
                        : "共有コンテナを利用できないため、linkshelf アプリを開いて保存します。"
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

                if let input = viewModel.payload?.bestInput,
                   let deepLink = LinkshelfConfig.makeSaveDeepLink(input: input) {
                    Button(hasAppGroup ? "linkshelf を開いて保存" : "linkshelf で保存") {
                        openDeepLink(deepLink)
                    }
                    .buttonStyle(.borderedProminent)
                }

                if viewModel.openAppUnavailable {
                    Text("アプリを自動で開けませんでした。ホーム画面から linkshelf を開いてください。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
            }

        case let .failed(message):
            cardContainer {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 40))
                    .foregroundStyle(.red)
                Text("保存できませんでした")
                    .font(.headline)
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                HStack(spacing: 12) {
                    Button("再試行") {
                        Task { await viewModel.retry() }
                    }
                    .buttonStyle(.borderedProminent)
                    Button("閉じる") {
                        onDismiss()
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
    }

    private func cardContainer<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(spacing: 12, content: content)
            .frame(maxWidth: .infinity)
            .padding(20)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
    }

    private func openDeepLink(_ url: URL) {
        openURL(url) { accepted in
            if accepted {
                onDismiss()
            } else {
                viewModel.openAppUnavailable = true
            }
        }
    }
}
