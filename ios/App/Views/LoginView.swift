import LinkshelfCore
import SwiftUI

struct LoginView: View {
    @Bindable var session: SessionStore

    var body: some View {
        NavigationStack {
            VStack(spacing: 28) {
                Spacer()

                VStack(spacing: 14) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 22, style: .continuous)
                            .fill(Color.accentColor)
                            .frame(width: 76, height: 76)
                        Image(systemName: "bookmark.fill")
                            .font(.system(size: 34, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    .shadow(color: Color.accentColor.opacity(0.25), radius: 12, y: 6)

                    Text(LinkshelfConfig.appName)
                        .font(.largeTitle.bold())

                    Text("Web アプリと同じアカウントでログインして、保存した記事や要約を同期します。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }

                VStack(spacing: 12) {
                    Button {
                        HapticEngine.shared.impactLight(enabled: session.preferences.hapticsEnabled)
                        Task {
                            await session.signIn()
                        }
                    } label: {
                        HStack(spacing: 8) {
                            if session.isAuthenticating {
                                ProgressView()
                                    .tint(.white)
                            } else {
                                Image(systemName: "person.badge.key.fill")
                            }
                            Text(session.isAuthenticating ? "ログイン中…" : "パスキーでログイン")
                                .fontWeight(.semibold)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(session.isAuthenticating)

                    if let error = session.authErrorMessage {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .multilineTextAlignment(.center)
                            .padding(.top, 4)
                    }

                    Text("接続先: \(session.preferences.serverEnvironment.displayLabel)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.top, 4)
                }
                .padding(.horizontal, 24)

                Spacer()

                Button("デモデータで試す") {
                    session.enterDemoMode()
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.bottom, 16)
            }
            .padding()
        }
    }
}
