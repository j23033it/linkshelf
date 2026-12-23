import LinkshelfCore
import SwiftUI

struct SettingsPreviewView: View {
    @Bindable var preferences: AppPreferences
    let onResetDemoData: () -> Void

    @State private var versionTapCount = 0
    @State private var lastHapticLabel = "ボタンを押して振動を確認できます"

    var body: some View {
        NavigationStack {
            Form {
                Section("アカウント・同期") {
                    LabeledContent("接続先", value: preferences.serverEnvironment.displayLabel)
                    LabeledContent("認証状態", value: "Phase 1 で実装予定")
                }

                Section {
                    Toggle("触覚フィードバック（Haptics）", isOn: $preferences.hapticsEnabled)
                        .onChange(of: preferences.hapticsEnabled) { _, enabled in
                            if enabled {
                                HapticEngine.shared.selection(enabled: true)
                            }
                        }

                    if preferences.hapticsEnabled {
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
                        Text("v\(preferences.appVersion) (Build \(preferences.buildNumber))")
                            .monospacedDigit()
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        handleVersionTap()
                    }

                    LabeledContent("Bundle ID", value: preferences.bundleIdentifier)
                    LabeledContent("更新配信", value: "SideStore カスタムソース")
                }

                if preferences.developerMenuUnlocked {
                    Section {
                        Toggle("デモデータモード", isOn: $preferences.demoModeEnabled)
                        Button("デモデータを初期状態に戻す") {
                            onResetDemoData()
                        }
                        Toggle("開発用サーバーを使う", isOn: $preferences.useCustomServer)
                        if preferences.useCustomServer {
                            TextField("http://localhost:5173", text: $preferences.customServerURLString)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.URL)
                            if LinkshelfConfig.validateBaseURL(preferences.customServerURLString) == nil {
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
        }
    }

    private func hapticButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(.bordered)
            .controlSize(.small)
    }

    private func handleVersionTap() {
        guard !preferences.developerMenuUnlocked else { return }
        versionTapCount += 1
        HapticEngine.shared.selection(enabled: preferences.hapticsEnabled)
        if versionTapCount >= 5 {
            preferences.developerMenuUnlocked = true
            HapticEngine.shared.success(enabled: preferences.hapticsEnabled)
        }
    }
}
