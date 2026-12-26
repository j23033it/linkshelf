import LinkshelfCore
import SwiftUI
import UIKit

@MainActor
struct SettingsView: View {
    @Bindable var session: SessionStore

    @State private var confirmAll = false
    @State private var logoutFeedback = AIFeedback()
    @State private var shareKeyBusy = false
    @State private var shareKeyMessage: String?
    @State private var shareKeyFailed = false
    @State private var confirmShareKeyReissue = false
    @State private var settingsFailed = false
    @State private var versionTapCount = 0
    @State private var showLogoutConfirm = false
    @State private var lastHapticLabel = "ボタンを押して振動を確認できます"

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        AISettingsView(session: session)
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            Label("AI の設定", systemImage: "sparkles").font(.headline)
                            if let settings = session.aiSettings {
                                Text("Gemini（\(settings.aiThinkingLevel.displayName)）· \(session.aiStatusLabel)")
                                    .font(.caption).foregroundStyle(session.aiStatusLabel == "稼働中" ? Color.green : .orange)
                            } else {
                                Text(settingsFailed ? "取得できませんでした" : "読み込み中…").font(.caption)
                            }
                        }
                    }
                    .accessibilityIdentifier("ai-settings-link")
                }
                Section("アカウント・同期") {
                    LabeledContent("接続先", value: session.preferences.serverEnvironment.displayLabel)
                    LabeledContent("状態") {
                        if session.isDemoMode {
                            Text("デモデータモード")
                                .foregroundStyle(.orange)
                        } else {
                            Label("ログイン済み", systemImage: "checkmark.circle.fill")
                                .foregroundStyle(.green)
                        }
                    }

                    if session.isDemoMode {
                        Button("デモを終了してログイン画面へ") {
                            session.exitDemoMode()
                        }
                    } else {
                        Link("Web 設定（パスキー管理・データ書き出し）を開く",
                             destination: URL(string: "https://linkshelf.0030514.xyz/settings")!)
                        Button("全デバイスからログアウト", role: .destructive) { confirmAll = true }
                            .disabled(session.aiBusy)
                            .confirmationDialog("この端末を含む全デバイスからログアウトしますか？", isPresented: $confirmAll, titleVisibility: .visible) {
                                Button("全デバイスからログアウト", role: .destructive) {
                                    logoutFeedback.run(session) {
                                        try await session.signOutAll()
                                        return "ログアウトしました。"
                                    }
                                }
                            }
                        logoutFeedback.banner
                        Button("ログアウト", role: .destructive) {
                            showLogoutConfirm = true
                        }
                    }
                }

                Section {
                    if SharedSessionStore.isContainerAvailable {
                        Label("共有シートと自動連携中", systemImage: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                    }
                    if session.isDemoMode {
                        Text("デモモードでは共有シート連携キーを発行できません。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Button {
                            prepareShareKeyCopy()
                        } label: {
                            HStack {
                                Label("共有シートを有効にする（キーをコピー）", systemImage: "square.and.arrow.up")
                                if shareKeyBusy {
                                    Spacer()
                                    ProgressView()
                                }
                            }
                        }
                        .disabled(shareKeyBusy)
                        .confirmationDialog(
                            "共有シート用の新しいキーを発行してコピーしますか？",
                            isPresented: $confirmShareKeyReissue,
                            titleVisibility: .visible
                        ) {
                            Button("発行してコピー") {
                                issueAndCopyShareKey()
                            }
                            Button("キャンセル", role: .cancel) {}
                        } message: {
                            Text("以前に発行した iOS ショートカット用のキーは使えなくなります。")
                        }
                        if let shareKeyMessage {
                            Label(
                                shareKeyMessage,
                                systemImage: shareKeyFailed ? "exclamationmark.triangle" : "checkmark.circle"
                            )
                            .foregroundStyle(shareKeyFailed ? Color.orange : .green)
                            .font(.subheadline)
                        }
                    }
                } header: {
                    Text("共有シート")
                } footer: {
                    Text("Safari や X の共有シートから linkshelf を開いたときに「コピーしたキーを貼り付けて保存」を 1 回押すと、次回からは共有シート内だけで保存できます。")
                }

                Section {
                    Toggle("触覚フィードバック（Haptics）", isOn: Binding(
                        get: { session.preferences.hapticsEnabled },
                        set: { newValue in
                            session.preferences.hapticsEnabled = newValue
                            session.syncSharedSession()
                            if newValue {
                                HapticEngine.shared.selection(enabled: true)
                            }
                        }
                    ))

                    if session.preferences.hapticsEnabled {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(lastHapticLabel)
                                .font(.caption)
                                .foregroundStyle(.secondary)

                            HStack(spacing: 8) {
                                hapticButton("選択") {
                                    HapticEngine.shared.selection(enabled: true)
                                    lastHapticLabel = "選択 (.selection) を実行しました"
                                }
                                hapticButton("軽タップ") {
                                    HapticEngine.shared.impactLight(enabled: true)
                                    lastHapticLabel = "軽タップ (.light) を実行しました"
                                }
                                hapticButton("スワイプ") {
                                    HapticEngine.shared.impactMedium(enabled: true)
                                    lastHapticLabel = "中衝撃 (.medium) を実行しました"
                                }
                            }

                            HStack(spacing: 8) {
                                hapticButton("完了") {
                                    HapticEngine.shared.success(enabled: true)
                                    lastHapticLabel = "完了 (.success) を実行しました"
                                }
                                hapticButton("注意") {
                                    HapticEngine.shared.warning(enabled: true)
                                    lastHapticLabel = "注意 (.warning) を実行しました"
                                }
                                hapticButton("エラー") {
                                    HapticEngine.shared.error(enabled: true)
                                    lastHapticLabel = "エラー (.error) を実行しました"
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                } header: {
                    Text("操作感")
                } footer: {
                    Text("タブ切替・お気に入り・スワイプ・保存結果に合わせて振動パターンを使い分けます。")
                }

                Section("アプリ情報") {
                    LabeledContent("バージョン") {
                        Text("v\(session.preferences.appVersion) (Build \(session.preferences.buildNumber))")
                            .monospacedDigit()
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        handleVersionTap()
                    }

                    LabeledContent("Bundle ID", value: session.preferences.bundleIdentifier)
                    LabeledContent("更新配信", value: "SideStore カスタムソース")
                }

                if session.preferences.developerMenuUnlocked {
                    Section {
                        Toggle("デモデータモード", isOn: Binding(
                            get: { session.isDemoMode },
                            set: { enabled in
                                if enabled {
                                    session.enterDemoMode()
                                } else {
                                    session.exitDemoMode()
                                }
                            }
                        ))
                        if session.isDemoMode {
                            Button("デモデータを初期状態に戻す") {
                                session.resetDemoData()
                            }
                        }
                        Toggle("開発用サーバーを使う", isOn: Binding(
                            get: { session.preferences.useCustomServer },
                            set: {
                                let previous = session.preferences.serverEnvironment.baseURL
                                session.preferences.useCustomServer = $0
                                if previous != session.preferences.serverEnvironment.baseURL { session.serverDidChange() }
                            }
                        ))
                        if session.preferences.useCustomServer {
                            TextField("http://localhost:5173", text: Binding(
                                get: { session.preferences.customServerURLString },
                                set: {
                                    let previous = session.preferences.serverEnvironment.baseURL
                                    session.preferences.customServerURLString = $0
                                    if previous != session.preferences.serverEnvironment.baseURL { session.serverDidChange() }
                                }
                            ))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            if LinkshelfConfig.validateBaseURL(session.preferences.customServerURLString) == nil {
                                Text("https:// またはローカルネットワークの http:// URL を入力してください。")
                                    .font(.caption)
                                    .foregroundStyle(.red)
                            }
                        }
                    } header: {
                        Text("開発・テストプレイメニュー")
                    } footer: {
                        Text("デモデータモードは通信せず動作するため、本番データや AI 利用枠を消費しません。")
                    }
                }
            }
            .navigationTitle("設定")
            .task(id: session.isDemoMode) {
                guard session.isSignedIn, !session.aiBusy else { return }
                do { try await session.loadAISettings(); settingsFailed = false }
                catch { settingsFailed = true }
            }
            .confirmationDialog("この端末からログアウトしますか？", isPresented: $showLogoutConfirm, titleVisibility: .visible) {
                Button("ログアウト", role: .destructive) {
                    Task {
                        await session.signOut()
                    }
                }
                Button("キャンセル", role: .cancel) {}
            }
        }
    }

    private func hapticButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(.bordered)
            .controlSize(.small)
    }

    private func handleVersionTap() {
        guard !session.preferences.developerMenuUnlocked else { return }
        versionTapCount += 1
        HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
        if versionTapCount >= 5 {
            session.preferences.developerMenuUnlocked = true
            HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
        }
    }

    private func prepareShareKeyCopy() {
        guard !shareKeyBusy else { return }
        shareKeyBusy = true
        shareKeyMessage = nil
        shareKeyFailed = false
        Task {
            defer { shareKeyBusy = false }
            do {
                if try await session.hasExistingIOSToken() {
                    HapticEngine.shared.selection(enabled: session.preferences.hapticsEnabled)
                    confirmShareKeyReissue = true
                } else {
                    try await performShareKeyCopy()
                }
            } catch {
                showShareKeyError(error)
            }
        }
    }

    private func issueAndCopyShareKey() {
        guard !shareKeyBusy else { return }
        shareKeyBusy = true
        shareKeyMessage = nil
        shareKeyFailed = false
        Task {
            defer { shareKeyBusy = false }
            do {
                try await performShareKeyCopy()
            } catch {
                showShareKeyError(error)
            }
        }
    }

    private func performShareKeyCopy() async throws {
        let key = try await session.issueShareSetupKey()
        UIPasteboard.general.string = key
        shareKeyFailed = false
        shareKeyMessage = "キーをコピーしました。Safari や X の共有シートで linkshelf を選び「コピーしたキーを貼り付けて保存」を押してください。"
        HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
    }

    private func showShareKeyError(_ error: Error) {
        shareKeyFailed = true
        shareKeyMessage = (error as? LinkshelfAPIError)?.localizedMessage ?? error.localizedDescription
        HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
    }
}
