import LinkshelfCore
import Observation
import SwiftUI
import UIKit

extension SessionStore {
    var aiStatusLabel: String {
        if usageStatus?.aiPaused ?? false { return "一時停止中" }
        if aiSettings?.aiApiKeyLast4 == nil { return "API キー未設定" }
        if usageStatus?.dailyLimitReached == true { return "本日の上限に到達" }
        return "稼働中"
    }
}

@MainActor
struct AISettingsView: View {
    @Bindable var session: SessionStore
    @State private var key = ""
    @State private var confirmDelete = false
    @State private var confirmTest = false
    @State private var keyFeedback = AIFeedback()
    @State private var modeFeedback = AIFeedback()
    @State private var confirmResume = false
    @State private var loadFailed = false
    @State private var feedback = AIFeedback()

    var body: some View {
        Form {
            if let settings = session.aiSettings {
                Section {
                    let running = session.aiStatusLabel == "稼働中"
                    Label(session.aiStatusLabel, systemImage: running ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                        .font(.headline).foregroundStyle(running ? Color.green : .orange)
                    if session.usageStatus?.aiPaused ?? false {
                        Text(ErrorStrings.japaneseAIError(session.usageStatus?.pauseReason ?? "ai_paused"))
                        Button("再開する") { confirmResume = true }
                            .confirmationDialog("待機中の処理を再開すると API 料金が発生する場合があります。", isPresented: $confirmResume, titleVisibility: .visible) {
                                Button("再開する") {
                                    feedback.run(session) {
                                        try await session.resumeAI()
                                        return "AI 処理を再開しました。"
                                    }
                                }
                            }
                    }
                    feedback.banner
                    if let usage = session.usageStatus { meters(settings, usage) }
                }
                Section("要約モード") {
                    Picker("要約モード", selection: Binding(
                        get: { settings.aiThinkingLevel },
                        set: { level in
                            modeFeedback.run(session) {
                                try await session.updateThinkingLevel(level)
                                return "「\(level.displayName)」に変更しました。"
                            }
                        }
                    )) {
                        ForEach(AIThinkingLevel.allCases, id: \.self) { level in
                            Text(level.displayName).tag(level)
                        }
                    }.pickerStyle(.segmented)
                    Text(settings.aiThinkingLevel.explanation).font(.footnote).foregroundStyle(.secondary)
                    modeFeedback.banner
                }
                keySection(settings.aiApiKeyLast4)
                Section("詳細") {
                    if let usage = session.usageStatus {
                        DisclosureGroup("トークン内訳") {
                            if let hour = usage.hour { tokens("直近 1 時間", hour) }
                            if let day = usage.day { tokens("直近 24 時間", day) }
                        }
                        if !usage.unknownUsagePaths.isEmpty {
                            DisclosureGroup("未確認の使用量項目") {
                                Text(usage.unknownUsagePaths.joined(separator: "\n"))
                            }
                        }
                    }
                    if let test = session.lastAITest {
                        DisclosureGroup("最後の接続診断") {
                            LabeledContent("結果", value: test.ok ? "成功" : "失敗")
                            LabeledContent("理由", value: test.reason)
                            LabeledContent("HTTP", value: test.httpStatus.map { String($0) } ?? "応答なし")
                            LabeledContent("所要時間", value: "\(test.durationMs) ms")
                            if !test.unknownUsagePaths.isEmpty {
                                Text("未確認の使用量項目\n" + test.unknownUsagePaths.joined(separator: "\n"))
                            }
                        }
                    }
                }.font(.subheadline)
            } else if !loadFailed {
                ProgressView()
            }
            if loadFailed {
                Button("設定を取得できませんでした。再読み込み") { Task { await refresh() } }
            }
        }
        .disabled(session.aiBusy)
        .navigationTitle("AI の設定")
        .navigationBarTitleDisplayMode(.inline)
        .task { if session.aiSettings == nil || session.usageStatus == nil { await refresh() } }
        .refreshable { await refresh() }
    }

    private func refresh() async {
        do { try await session.loadAISettings(); loadFailed = false }
        catch { loadFailed = true }
    }

    @ViewBuilder private func meters(_ settings: AISettingsResponse, _ usage: AIUsageStatus) -> some View {
        costMeter("直近 1 時間", usage.hour, settings.costLimit1h)
        costMeter("直近 24 時間", usage.day, settings.costLimit24h)
        if let cost = usage.weekCost {
            LabeledContent("今週の推定費用（月〜日）", value: String(format: "$%.4f", cost))
        }
        meter("今日の処理件数", Double(usage.today), Double(usage.dailyLimit), "\(usage.today) / \(usage.dailyLimit)")
    }

    @ViewBuilder private func costMeter(_ name: String, _ window: AIWindowUsage?, _ limit: Double) -> some View {
        if let window {
            meter(name + "の推定費用", window.estimatedCost, limit,
                  String(format: "$%.4f / $%.2f", window.estimatedCost, limit))
        } else {
            LabeledContent(name, value: "費用を取得できません")
        }
    }

    private func meter(_ name: String, _ value: Double, _ limit: Double, _ display: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            LabeledContent(name, value: display)
            ProgressView(value: limit > 0 ? min(value / limit, 1) : 1).accessibilityHidden(true)
        }.font(.subheadline).monospacedDigit().accessibilityElement(children: .combine)
    }

    private func tokens(_ name: String, _ window: AIWindowUsage) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("\(name) · \(window.calls) 回").bold()
            LabeledContent("入力", value: "\(window.inputTokens)")
            LabeledContent("うちキャッシュ入力", value: "\(window.cachedInputTokens)")
            LabeledContent("うち書き込み", value: "\(window.cacheWriteTokens)")
            LabeledContent("出力", value: "\(window.outputTokens)")
            LabeledContent("未知の追加分", value: "\(window.unknownTokens)")
        }.monospacedDigit()
    }

    private func keySection(_ suffix: String?) -> some View {
        Section("Gemini API キー") {
            LabeledContent("登録状況", value: suffix.map { "登録済み · ••••\($0)" } ?? "未登録")
            HStack {
                SecureField("API キーを入力", text: $key)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().privacySensitive()
                PasteButton(payloadType: String.self) { values in
                    key = values.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                }.labelStyle(.iconOnly).accessibilityLabel("貼り付け")
            }
            Link("Google AI Studio でキーを取得", destination: URL(string: "https://aistudio.google.com/apikey")!)
                .font(.subheadline)
            Button("キーを保存") {
                keyFeedback.run(session) {
                    defer { key = "" }
                    try await session.saveAIKey(key)
                    return "キーを保存しました。"
                }
            }.disabled(key.isEmpty)
            if suffix != nil {
                Button("登録済みキーを削除", role: .destructive) { confirmDelete = true }
                    .disabled(!key.isEmpty)
                    .confirmationDialog("登録済みのキーを削除しますか？", isPresented: $confirmDelete, titleVisibility: .visible) {
                        Button("削除", role: .destructive) {
                            keyFeedback.run(session) {
                                try await session.deleteAIKey()
                                return "キーを削除しました。"
                            }
                        }
                    }
            }
            Button("接続テスト") { confirmTest = true }
                .disabled(suffix == nil || !key.isEmpty)
                .confirmationDialog("保存済みのキーで接続しますか？", isPresented: $confirmTest, titleVisibility: .visible) {
                    Button("接続テスト") {
                        keyFeedback.run(session) {
                            let result = try await session.testAIConnection()
                            guard result.ok else { throw TestFailure(reason: result.error ?? result.reason) }
                            return session.isDemoMode ? "デモの接続確認が完了しました。" : "接続できました。"
                        }
                    }
                } message: {
                    Text(session.isDemoMode ? "デモでは通信しません。" : "テスト回数を消費し、API の利用料金が発生します。")
                }
            if session.aiBusy { ProgressView("処理中…") }
            keyFeedback.banner
        }
    }

    private struct TestFailure: LocalizedError {
        let reason: String
        var errorDescription: String? { "接続できませんでした。" + ErrorStrings.japaneseAIError(reason) }
    }
}

@Observable
final class AIFeedback {
    private var message = ""
    private var failed = false

    @ViewBuilder var banner: some View {
        if !message.isEmpty {
            Label(message, systemImage: failed ? "exclamationmark.triangle" : "checkmark.circle")
                .foregroundStyle(failed ? Color.orange : .green).font(.subheadline)
        }
    }

    @MainActor func run(_ session: SessionStore, operation: @escaping @MainActor () async throws -> String) {
        guard !session.aiBusy else { return }
        session.aiBusy = true
        message = ""
        Task {
            defer { session.aiBusy = false }
            do {
                message = try await operation()
                failed = false
                HapticEngine.shared.success(enabled: session.preferences.hapticsEnabled)
            } catch {
                failed = true
                message = (error as? LinkshelfAPIError)?.localizedMessage ?? error.localizedDescription
                HapticEngine.shared.error(enabled: session.preferences.hapticsEnabled)
            }
        }
    }
}
