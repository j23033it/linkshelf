# linkshelf iOS ネイティブアプリ化 方針書

> 作成日：2026-12-23
> 位置づけ：linkshelf の iOS ネイティブアプリ（Swift / SwiftUI）開発における設計・運用・テストプレイの合意方針。実装に着手し仕様が確定した段階で、正本ドキュメント（`docs/requirements.md`・`docs/design/screens.md`）にも反映する。

---

## 1. 目的と前提条件

### 目指す姿
- 現在の Web アプリ（PWA）と Cloudflare Workers + D1 バックエンドはそのまま維持する。
- 一般的な SaaS と同じように、**Web アプリと iPhone アプリで同じアカウントにログインし、共通のデータ（記事・要約・タグ・リスト・既読・お気に入り・AI 設定）を操作できる**構成にする。
- Swift / SwiftUI によるネイティブ UI と触覚フィードバック（Haptics）を取り入れ、iPhone での日常的な閲覧・整理を直感的で気持ちよい体験にする。
- 引き続き API キーはアプリ側で設定する方式とし、一般のユーザー向けアプリのようにわかりやすい設定画面へ刷新する。

### 前提条件・制約
| 項目 | 条件・方針 |
|---|---|
| 開発マシン | **Mac なし（Windows のみ）** |
| Apple 開発者アカウント | Apple Developer Program に加入し、TestFlight の内部テストで配布する |
| リポジトリ構成 | 既存の単一リポジトリ（`linkshelf`）を **Public 化** し、`ios/` 配下に iOS アプリを配置するモノレポ構成 |
| 課金ガードレール | Apple Developer Program の年会費を前提とし、Cloudflare と GitHub Actions は無料枠内で運用する。AI API の従量課金および暴走防止（fail-closed・費用上限・停止スイッチ）は既存仕様を一切緩めない |

---

## 2. 全体アーキテクチャ

```text
[Web アプリ (PWA)] ──────(セッション Cookie + パスキー)──────┐
[iOS アプリ (SwiftUI)] ──(Bearer セッション + Keychain)─────┼──▶ [Cloudflare Workers]
[Chrome 拡張 / iOS ショートカット] ──(ingest トークン)───────┤       ├ D1 (SQLite + FTS5)
[MCP クライアント] ──────────────────(mcp トークン)──────────┘       ├ Queues (fetch / ai / thumbnail)
                                                                     └ AI Gateway
```

- 既存の REST API（`/api/items`、`/api/lists`、`/api/tags`、`/api/settings/ai` など）は Web と iOS で共用する。
- バックエンド（Cloudflare Workers）の主な追加変更は、**iOS アプリ向けの認証フロー（4 章）**のみに抑える。

---

## 3. GitHub Actions と TestFlight による内部配布

### 3.1 ビルドとテスト
`ios/**` または `.github/workflows/ios.yml` を変更する PR と main への push、手動実行で `test-and-screenshots` が動く。macOS ランナーで LinkshelfCore をテストし、XcodeGen でプロジェクトを生成してシミュレーターのライト・ダーク両方の画面を撮影する。

### 3.2 署名とアップロード
テスト成功後、`main` への対象 push または `main` ブランチで `upload_testflight` を有効にした手動実行に限り、`deploy-testflight` を実行する。PR や `main` 以外のブランチでは配信しない。

1. [移行手順](ios-testflight-migration.md)の Phase 1・2 で Apple 側の設定と GitHub Secrets 4 件を準備する。ジョブは読み取り権限で動き、設定不足なら開始時に停止する。
2. `ios/version.txt` を表示バージョン、`github.run_number` をビルド番号として Release アーカイブを作る。本体と共有拡張にアドホック署名で権限を埋め込み、両方の App Group・`UIDeviceFamily == [1]`・`PrivacyInfo.xcprivacy` を検証する。
3. App Store Connect API キーを使い、`xcodebuild -exportArchive` の自動署名（Cloud Signing）でまず `destination=export` の IPA を書き出して同じ項目（App Group・`UIDeviceFamily`・`PrivacyInfo.xcprivacy`）を再検証し、合格した場合のみ `destination=upload` で内部テスト専用ビルドをアップロードする。終了時に一時鍵・書き出し設定・IPA を削除する。

### 3.3 実機への配布
App Store Connect で処理が完了したビルドを内部テストグループに配布する。[iPhone 導入・更新ガイド](ios-setup-guide.md)に沿って TestFlight の自動アップデートを有効にし、各ビルドの 90 日の期限前に次のビルドへ更新する。

---

## 4. ログイン・認証設計（同じアカウントで入る仕組み）

現在のバックエンド（`src/server/index.ts`）は「セッション Cookie ＋ `Origin` 完全一致」を前提としている。既存の Web ログインを再利用するため、**ブラウザ認証シート方式（Authorization Code Flow + PKCE）** を採用する。

### 4.1 ログインフロー
1. iOS アプリが PKCE 用の `code_verifier` / `code_challenge`（S256）と `state` を生成し、iOS 標準の **`ASWebAuthenticationSession`** で `https://linkshelf.0030514.xyz/auth/mobile` を開く。
2. Safari のコンテキストで開くため、**既存のパスキー（Face ID）でそのまま本人確認できる**（Safari でログイン済みなら確認操作のみ、未ログインならパスキー認証）。
3. 認証完了後、サーバーは短命（60 秒有効・1 回限り消費）の認可コード `code` を D1 に保存し、`linkshelf://auth/callback?code=...&state=...` へリダイレクトする。
4. iOS アプリがコールバックを受け取り、`state` を検証したうえで `POST /api/auth/mobile/exchange` に `code` と `code_verifier` を送信する。
5. サーバーは PKCE を検証して `code` を消費し、既存の `sessions` テーブルにモバイルセッションを作成して生のセッショントークンを返す（DB には従来どおり SHA-256 ハッシュのみ保存）。
6. iOS アプリは受け取ったセッショントークンを **iOS Keychain**（端末限定・初回ロック解除後アクセス可）に保存し、以後の API リクエストは `Authorization: Bearer <session_token>` で送信する。

### 4.2 バックエンドのセキュリティ設計
- **CSRF 対策の維持**：
  - Cookie 認証のリクエストは従来どおり `Origin === APP_ORIGIN` を必須とする。
  - `Authorization: Bearer` を使うリクエストではセッション Cookie を読まない（Bearer 認証はブラウザが自動付与しないため、非ブラウザクライアントとして `Origin` ヘッダなしを許可する）。
  - 既存の `/api/ingest`（`ios` / `extension` トークン）および `/mcp`（`mcp` トークン）とのスコープ分離は維持し、API トークンで通常画面 API は呼べないようにする（セッション用トークンは `sessions` テーブルで照合）。
- **アカウント・セッションの統一**：
  - 有効期限は Web と同じ **400 日・スライディング延長**。
  - Web 側の「全セッションからログアウト（`POST /api/auth/logout-all`）」を実行すると、`sessions` テーブルがクリアされるため iOS アプリも即座にログアウトされる。
  - iOS 側のログアウト（`POST /api/auth/logout`）はその端末のセッションのみ無効化し、Keychain から削除する。

---

## 5. Swift ネイティブ UI・触覚フィードバック（Haptics）設計

### 5.1 技術スタックとモジュール分割
- **SwiftUI（ターゲット：iOS 17 以上）**：`@Observable`、`NavigationStack`、標準 `.sensoryFeedback`、`ContentUnavailableView` を活用する。
- **外部ライブラリ依存は原則ゼロ**：ビルド時間短縮・保守性向上のため、Apple 標準フレームワーク（SwiftUI / Foundation / AuthenticationServices / Security / SafariServices）中心で構築する。
- **モジュール構成**：
  ```text
  ios/
  ├── project.yml                  # XcodeGen 設定
  ├── Packages/
  │   └── LinkshelfCore/           # 純粋 Swift（APIクライアント・モデル・状態管理・日付/URL整形）
  │       ├── Sources/
  │       └── Tests/               # Windows 上でも `swift test` で実行可能
  └── App/                         # SwiftUI 画面・Keychain・Haptics・モックデータ
      ├── Views/
      ├── Services/
      └── Resources/
  ```

### 5.2 画面構成とネイティブ体験
基本の画面構造・情報設計は `docs/design/screens.md` に揃えつつ、iOS ネイティブならではの操作性を取り入れる。

- **ナビゲーション**：下部タブバー（ホーム / リスト / タグ / 設定）、検索、URL 保存ボタン（シート表示）。
- **ホーム・一覧**：
  - 「すべて / 未読 / お気に入り」のセグメント切替、日付見出し（今日 / 昨日 / 日付）、サムネイル・ひとこと・未読ドット・追記ありバッジ・タグ（最大 2 個）。
  - 検索語が空の「すべて」では、どちらの並び順でも日付見出しの前に「しばらく読んでいない記事」を 1 件表示。どの画面からでもその記事を開くか、× を押すと端末ごとに当日（日本時間）中は非表示。
  - **スワイプアクション**：ボタンタップ不要のワンステップ・スワイプで操作する（しきい値到達で触覚フィードバックが鳴り、指を離すと即実行）。右スワイプでお気に入りの登録 / 解除、左スワイプでアーカイブ（アーカイブ済みアイテムではホームに戻す）。アーカイブ時は同時に既読化し、Undo トーストを表示する。
  - **プル・トゥ・リフレッシュ**：下スワイプで最新取得。
  - **長押しコンテキストメニュー**：URL コピー、元ページを開く、お気に入りの追加 / 解除、アーカイブ / ホームに戻す、既読 / 未読の切り替え、削除。削除は詳細画面と同じ確認ダイアログで「削除」を選ぶと実行する。
- **詳細画面**：
  - 表示時に自動で既読化（未読追記のウォーターマーク対応）。
  - 要点・要約・追記（新着バッジ）・引用元・リンク先・タグ/リストチップを表示。
  - 「取得した本文」の後に「関連記事」を最大 3 件表示。タップで詳細を開き、戻ると元の記事に戻る。取得中・該当なし・失敗時は欄ごと隠す。
  - 下部アクション：X のアイテムは `https://x.com/i/status/{ID}` で X アプリへ遷移、Web は `SFSafariViewController`（または Safari）で開く。
  - 右上メニュー：★ お気に入り、アーカイブ / ホームに戻す、⋯ メニュー（未読にする / 再要約 / タグ・リストを修正 / 削除）。
  - 統合済み ID（`404` + `merged_into`）を開いた場合は生存側へシームレスに遷移。

### 5.3 触覚フィードバック（Haptics）設計
Apple の Human Interface Guidelines に沿い、操作の意味ごとに強弱・パターンを使い分ける（すべてを強く振動させない）。設定画面に **「触覚フィードバック」ON/OFF トグル** を設ける。

| 操作 | Haptics 種別 | 目的 |
|---|---|---|
| タブ切替・セグメント切替（すべて/未読/お気に入り）・並び順変更 | `.selection` | 軽快な切替の手応え |
| ★ お気に入りトグル・チップ選択・URL 保存ボタン押下 | `.impact(weight: .light)` | 確かな操作感 |
| 一覧スワイプのしきい値到達・プル更新の発火 | `.impact(weight: .medium)` | アクション確定の合図 |
| URL 保存成功・接続テスト成功・URL コピー・タグ統合適用 | `.success` | 完了の安心感 |
| 重複保存（「保存済みです」）・上限到達の注意 | `.warning` | 注意喚起 |
| 通信失敗・認証エラー・削除失敗 | `.error` | 失敗の即時伝達 |

---

## 6. 一般向けにわかりやすい API キー設定画面の設計

現在の Web 設定画面（`src/client/ai-settings.tsx`）は機能網羅性が高い一方、優先/予備・自由入力モデル・2 段階保存・4 種の単価・診断コードがフラットに並んでいる。iOS アプリでは**段階的開示（Progressive Disclosure）**を取り入れ、一般の SaaS アプリのようなわかりやすさに整理する。

### 6.1 2 層構造
1. **メイン画面「AI 設定」（普段使う項目だけ）**
   - **稼働ステータスカード（最上部）**：
     - 状態バッジ（「稼働中 ✓」「一時停止中」「API キー未設定」）。停止中は理由をやさしい日本語で表示し、「再開する」ボタンを配置（確認ダイアログあり）。
     - 今日の処理件数・利用状況のシンプルなプログレスバー（Google 無料枠時は 1 分間・1 日の利用枠をわかりやすく表示）。
   - **使う AI サービス**：
     - カード形式で選択（例：`Google Gemini（無料枠あり・おすすめ）`、`OpenAI`、`DeepSeek`、`engy`）。
     - サービスを選ぶと推奨モデルが自動設定され、モデル名を普段意識しなくて済む。
   - **ワンストップの API キー登録**：
     - 現在の「サービスを保存 → 後からキーを保存」の 2 段階手順を UI 側で吸収し、**「サービス選択 → API キー貼り付け → 保存して接続テスト」** を 1 フローで完結させる（内部で順番に既存 API を呼び出す）。
     - 登録済み時は「登録済み（末尾 ••••1234）」と表示し、変更・削除を明快に配置。
     - キー入力欄のすぐ近くに「API キーの取得方法」ミニガイド（各社コンソールへの案内）を置く。
2. **「詳細設定」画面（必要なときだけ開く）**
   - 予備の AI サービス設定（混雑時・回数制限時の自動フォールバック。画像付き X ポストの待機動作の説明含む）
   - モデル名の手動変更
   - 単価の手動カスタマイズ（入力 / キャッシュ入力 / キャッシュ書き込み / 出力）
   - 使いすぎ防止の上限設定（1 日の処理件数・直近 1 時間 / 24 時間の費用上限）
   - 開発者向け診断情報（接続テストの HTTP ステータス・所要時間・未知 usage 項目パス・トークン内訳）

### 6.2 維持する安全装置（既存仕様の厳守）
- API キーはサーバー側（D1）で AES-GCM 暗号化保存し、アプリへは末尾 4 文字以外返さない。
- 接続テスト・AI 処理再開は AI 呼び出しや費用が発生し得るため、実行前に必ず確認ダイアログを出す。
- 費用上限・日次件数上限・fail-closed 停止はサーバー側の既存制御をそのまま適用する。
- ※まずは iOS アプリ側で先行導入し、使い心地が良ければ Web 側（`src/client/ai-settings.tsx`）への反映も検討する。

---

## 7. 効率的なテストプレイ・開発運用ループ

Mac なし環境での「修正 → 確認 → 改善」のサイクルを最短化するため、3 段階の検証ループを用意する。

```text
[1. 手元テスト (数秒)]       Windows で LinkshelfCore の `swift test`（通信・状態管理のバグを即発見）
         │
         ▼
[2. 見た目確認 (2〜3分)]     GitHub Actions の iOS シミュレーターが主要画面のスクショを自動撮影
         │                   → 実機に入れずに PC でライト/ダークのレイアウトを確認・修正
         ▼
[3. 実機テストプレイ]        TestFlight で対象ビルドをインストールし、
                             Haptics の感触・スワイプ操作・実データ連携を確認
```

### テストプレイを安全・快適にするアプリ内機能
設定画面のバージョン表記を連続タップすると開く**開発メニュー**に以下を組み込む。
- **デモデータモード**：通信せずダミーデータで全画面・スワイプ・削除・Haptics・AI 設定画面の操作感を試せる（本番 D1 を汚さず、AI 料金も発生しない）。
- **接続先切替（本番 / 開発用）**：バックエンド変更を伴うテスト時に、Windows 上のローカル開発サーバー（Cloudflare Tunnel 等の一時 URL）へ切り替えてエンドツーエンド確認できる。

---

## 8. 開発フェーズ

| フェーズ | 内容 | 完了の目安（ゴール） |
|---|---|---|
| **Phase 0** | XcodeGen・SwiftUI の最小構成と GitHub Actions によるテスト、画面撮影、Cloud Signing、TestFlight 配信を整備する | main への対象 push 後に iPhone の TestFlight から更新できる |
| **Phase 1** | **共通アカウントログインの開通**<br>・Workers 側にモバイル認証（`ASWebAuthenticationSession` + PKCE + Bearer セッション）追加<br>・`LinkshelfCore` の API クライアント＋テスト構築<br>・iOS ログイン画面と Keychain 保存の実装 | iOS アプリから既存パスキー（Face ID）でログインし、自分のデータ一覧を取得できる |
| **Phase 2** | **閲覧コア ＆ Haptics 実装**<br>・ホーム（すべて/未読/お気に入り・日付見出し・サムネイル・ひとこと・無限スクロール）<br>・詳細（要約・追記・引用元・リンク先・自動既読・X アプリ遷移）<br>・検索、スワイプアクション、プル更新、Haptics、デモデータモード | 日常の閲覧が Web/PWA より快適に使える |
| **Phase 3** | **保存・整理機能**<br>・URL 保存シート（重複時の既存記事への遷移含む）<br>・リスト一覧・作成/編集/削除/一括削除<br>・タグ一覧・似たタグをまとめる（AI 提案・適用）<br>・失敗したアイテム一覧・手動再要約・AI 停止バナー | 閲覧・保存・整理の日常操作がすべて iOS アプリ内で完結する |
| **Phase 4** | **新 API キー設定画面 ＆ アカウント設定**<br>・2 層構造のわかりやすい AI 設定・使用量表示・詳細設定<br>・触覚フィードバック設定・ログアウト・JSON エクスポート導線 | 一般向けアプリ水準の設定体験が揃い、常用移行できる |

---

## 9. 運用上のガードレール（`AGENTS.md` 準拠）

- **デプロイ・外部操作の確認**：Cloudflare Workers への本番デプロイ（`wrangler deploy`）、本番 D1 マイグレーション適用、GitHub の Public 化・push などの外部操作は、必ず事前にユーザーの了承を得てから実行する。
- **ドキュメント同期**：各フェーズで API・認証・画面仕様を追加変更した際は、`docs/requirements.md` および `docs/design/screens.md` も同じコミットで更新する。
