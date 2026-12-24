import LinkshelfCore
import Observation
import SwiftUI
import UIKit

@MainActor
@Observable
final class ShareExtensionViewModel {
    enum Phase: Equatable {
        case loadingInput
        case noURL
        case saving
        case saved(id: String, canonicalURL: String)
        case duplicate(id: String, canonicalURL: String)
        case needsSetup(expired: Bool, hasAppGroup: Bool)
        case failed(message: String)
    }

    private enum AuthMethod {
        case session(token: String, baseURL: URL, hapticsEnabled: Bool, fromAppGroup: Bool)
        case ingest(token: String, baseURL: URL)
    }

    var phase: Phase = .loadingInput
    var payload: SharePayload?
    var manualSetupKey = ""
    var setupError: String?
    var openAppUnavailable = false
    private var isSaving = false

    func start(with payload: SharePayload?) async {
        self.payload = payload
        guard let payload, payload.hasShareableURL else {
            phase = .noURL
            return
        }
        await attemptSave(payload)
    }

    func retry() async {
        guard let payload, payload.hasShareableURL else {
            phase = .noURL
            return
        }
        await attemptSave(payload)
    }

    func activateFromClipboardAndSave() async {
        setupError = nil
        let raw = UIPasteboard.general.string ?? ""
        await activateAndSave(withRawKey: raw, fromPasteboard: true)
    }

    func activateFromManualInputAndSave() async {
        setupError = nil
        await activateAndSave(withRawKey: manualSetupKey, fromPasteboard: false)
    }

    private func activateAndSave(withRawKey raw: String, fromPasteboard: Bool) async {
        guard let parsed = LinkshelfConfig.parseShareSetupKey(raw) else {
            HapticEngine.shared.warning(enabled: true)
            setupError = fromPasteboard
                ? "クリップボードに有効な共有キーがありません。linkshelf アプリの「設定」→「共有シートを有効にする」からコピーしてください。"
                : "共有キーの形式が正しくありません。linkshelf アプリの「設定」からコピーしたキーを貼り付けてください。"
            return
        }
        guard ShareExtensionKeychain.saveIngestCredentials(token: parsed.token, baseURL: parsed.baseURL) else {
            HapticEngine.shared.error(enabled: true)
            setupError = "共有キーを端末に保存できませんでした。"
            return
        }
        manualSetupKey = ""
        guard let payload, payload.hasShareableURL else {
            phase = .noURL
            return
        }
        await save(payload, using: .ingest(token: parsed.token, baseURL: parsed.baseURL))
    }

    private func resolveAuthMethod() -> AuthMethod? {
        if let creds = SharedSessionStore.load() {
            let baseURL = LinkshelfConfig.validateBaseURL(creds.baseURL) ?? LinkshelfConfig.productionBaseURL
            return .session(token: creds.token, baseURL: baseURL, hapticsEnabled: creds.hapticsEnabled, fromAppGroup: true)
        }
        if let sharedToken = ShareExtensionKeychain.loadSharedMainSessionToken() {
            return .session(token: sharedToken, baseURL: LinkshelfConfig.productionBaseURL, hapticsEnabled: true, fromAppGroup: false)
        }
        if let ingest = ShareExtensionKeychain.loadIngestCredentials() {
            return .ingest(token: ingest.token, baseURL: ingest.baseURL)
        }
        return nil
    }

    private func attemptSave(_ payload: SharePayload) async {
        guard let auth = resolveAuthMethod() else {
            phase = .needsSetup(expired: false, hasAppGroup: SharedSessionStore.isContainerAvailable)
            return
        }
        await save(payload, using: auth)
    }

    private func save(_ payload: SharePayload, using auth: AuthMethod) async {
        guard !isSaving else { return }
        isSaving = true
        phase = .saving
        defer { isSaving = false }

        let hapticsEnabled: Bool
        switch auth {
        case let .session(_, _, enabled, _): hapticsEnabled = enabled
        case .ingest: hapticsEnabled = true
        }

        do {
            let response: SaveItemResponse
            switch auth {
            case let .session(token, baseURL, _, _):
                response = try await LinkshelfAPIClient(baseURL: baseURL).saveSharedItem(token: token, payload: payload)
            case let .ingest(token, baseURL):
                response = try await LinkshelfAPIClient(baseURL: baseURL).ingestSharedItem(token: token, payload: payload)
            }

            if response.duplicate {
                HapticEngine.shared.warning(enabled: hapticsEnabled)
                phase = .duplicate(id: response.id, canonicalURL: response.canonicalURL)
            } else {
                SharedSessionStore.markShareSaved()
                HapticEngine.shared.success(enabled: hapticsEnabled)
                phase = .saved(id: response.id, canonicalURL: response.canonicalURL)
            }
        } catch LinkshelfAPIError.unauthorized {
            switch auth {
            case let .session(_, _, _, fromAppGroup):
                if fromAppGroup { SharedSessionStore.clear() }
            case .ingest:
                ShareExtensionKeychain.deleteIngestCredentials()
            }
            HapticEngine.shared.error(enabled: hapticsEnabled)
            phase = .needsSetup(expired: true, hasAppGroup: SharedSessionStore.isContainerAvailable)
        } catch let error as LinkshelfAPIError {
            HapticEngine.shared.error(enabled: hapticsEnabled)
            phase = .failed(message: error.localizedMessage)
        } catch {
            HapticEngine.shared.error(enabled: hapticsEnabled)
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
    @State private var showManualInput = false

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

        case let .needsSetup(expired, hasAppGroup):
            cardContainer {
                Image(systemName: "square.and.arrow.up.circle.fill")
                    .font(.system(size: 40))
                    .foregroundStyle(Color.accentColor)
                Text(expired ? "共有シートの再連携が必要です" : "共有シートの初期設定（最初だけ）")
                    .font(.headline)
                    .multilineTextAlignment(.center)
                Text(
                    hasAppGroup
                        ? "linkshelf アプリでログインすると共有シートから保存できます。または「設定」から共有キーをコピーして貼り付けてください。"
                        : "linkshelf アプリの「設定」→「共有シートを有効にする」でキーをコピーし、下のボタンを押してください。次回からはこの画面でそのまま保存できます。"
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

                Button {
                    Task { await viewModel.activateFromClipboardAndSave() }
                } label: {
                    Label("コピーしたキーを貼り付けて保存", systemImage: "doc.on.clipboard")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)

                if let setupError = viewModel.setupError {
                    Text(setupError)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                }

                if showManualInput {
                    HStack(spacing: 8) {
                        SecureField("共有キーを入力", text: $viewModel.manualSetupKey)
                            .textFieldStyle(.roundedBorder)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("保存") {
                            Task { await viewModel.activateFromManualInputAndSave() }
                        }
                        .buttonStyle(.bordered)
                        .disabled(viewModel.manualSetupKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } else {
                    Button("キーを手動で入力する") {
                        showManualInput = true
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }

                if let input = viewModel.payload?.bestInput,
                   let deepLink = LinkshelfConfig.makeSaveDeepLink(input: input) {
                    Divider()
                    Button("今回はアプリを開いて保存") {
                        openDeepLink(deepLink)
                    }
                    .font(.footnote)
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
