# linkshelf

karakeep の置き換えとして作成した、自分専用のブックマーク Web アプリ（PWA）です。Cloudflare Workers + D1 + Queues + AI Gateway（Cloudflare 無料プラン）上で動作し、X のポストやウェブページを保存して Gemini で日本語要約・タグ付け・リスト振り分けを行います。

- **正本ドキュメント**
  - 要件・仕様：[docs/requirements.md](docs/requirements.md)
  - 画面設計：[docs/design/screens.md](docs/design/screens.md)
  - iOS ネイティブアプリ設定手順：[docs/ios-setup-guide.md](docs/ios-setup-guide.md)

---

## 手元にある本番データのバックアップ（忘れないこと）

2026-10-26、karakeep のデータを取り込む直前に、本番のデータのコピーをこの PC に保存しました。

- 場所：`migration/data/production-before-import/`（git には入らない）
- 中身：その時点の本番データ全部（パスキー、ログイン中のセッション、AI の設定と暗号化した API キー、試しに保存した 2 件、AI の呼び出し記録など）
- 目的：取り込みで壊れたときに元へ戻すため（取り込みは成功済み）
- 注意：パスキーや暗号化したキーが入っているので、GitHub に上げたり人に渡したりしないこと
- 戻し方：[migration/README.md](migration/README.md) の復元手順を参照
- 不要になったらフォルダごと削除してよい

---

## 主な機能

- **保存（取り込み）**
  - Web アプリ（PWA）、Chrome 拡張（`extension/`）、iOS ショートカット（`/guides/ios.html`）、iOS ネイティブアプリ（`ios/`）から URL・共有テキストを保存
  - URL 正規化による重複防止（X の別ドメイン・追跡パラメータ・セルフスレッドの別ポスト、Web の `www.`・末尾 `/`・http/https の違いを同一視）
  - **引用による整理**：保存済み記事を引用する X ポストは、AI が新情報の有無を判定し既存記事への「追記」として統合
- **本文・メディア取得**
  - **X**：FxTwitter API v2（予備：vxTwitter / Syndication）で本文・長文・セルフスレッド・引用元・X 記事・画像 URL・ポスト内の外部リンク先（最大 2 件）を取得
  - **Web**：HTML / PDF を Workers AI の `AI.toMarkdown()` で本文抽出（失敗時は HTMLRewriter による代替抽出）、head から OG サムネイル URL を取得
- **AI 要約・分類（Gemini 有料 Tier 一本化）**
  - **モデル**：Cloudflare AI Gateway 経由の **Gemini ネイティブ API（`generateContent`）** で `gemini-helium`（有料 Tier）を使用
  - **要約モード切替**：設定画面から **`標準`（`low`・既定）** と **`じっくり`（`medium`）** の 2 択をタップ 1 回で切り替え可能
  - **出力**：タイトル要約、ひとこと（hook）、要点 3〜5 個、詳細要約、タグ（既存タグ・別名優先）、既存リストへの自動振り分け
  - **X 画像の要約**：X の通常要約では `pbs.twimg.com` の静止画（最大 4 枚・合計 512 KiB 以内）を `inlineData` で添付し、グラフやスクリーンショットの内容も要約に反映
  - Web と iOS で要約モードの切り替え、Gemini API キーの管理、接続テストと診断、使用量の確認、停止時の再開ができます。件数・費用の上限は表示のみで、単価や上限の編集欄はありません。
  - **暴走防止（fail-closed）**：事前費用予約・精算（思考トークンも出力単価で計上）、1 時間 / 24 時間の費用上限、日次処理件数上限（日本時間 0 時リセット）、連続 429 停止、`usageMetadata` の未知項目検知による自動停止、AI Gateway の日次 Spend limit による 2 段構え
- **閲覧・検索・整理**
  - スマホ（下部タブバー）・タブレット（2 列）・PC（3 列）のレスポンシブ UI、ライト / ダーク対応
  - 既読 / 未読、お気に入り、未読追記の「新着」表示、失敗アイテム一覧（`/failed`）
  - 全文検索（3 文字以上は FTS5 trigram、1〜2 文字は `LIKE`）
  - AI による似たタグの統合・公式表記への改名提案（承認制）、リスト管理、全件 JSON エクスポート
- **認証・外部連携**
  - パスキー（WebAuthn）によるログイン（セッションは最長 400 日・スライディング延長）。iOS ネイティブアプリ向け PKCE ログイン（`/auth/mobile`）にも対応
  - 用途別 Bearer トークン（iPhone ショートカット / Chrome 拡張 / MCP）
  - **MCP サーバー（`/mcp`）**：Streamable HTTP（JSON 応答）でアイテム検索・詳細・削除、リスト操作、タグ整理、再要約を提供（60 秒あたり 60 POST 制限）。登録手順は `/guides/mcp.html`

---

## ローカル開発（Node 24 / Windows PowerShell）

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars
# .dev.vars を編集し、ダミー値をローカル用の値に置き換える
npm run db:migrate:local
npm run dev
```

ブラウザで **http://localhost:5173** を開きます（WebAuthn と Origin 検証のため IP アドレスではなく `localhost` を使用）。

- `.dev.vars` の設定値：
  - `SETUP_SECRET`：初回パスキー登録用の合言葉
  - `ENCRYPTION_KEY`：暗号論的に安全な乱数 32 バイトを Base64 エンコードした鍵（Gemini API キーの AES-256-GCM 暗号化に使用）
  - `CF_AIG_TOKEN`：Cloudflare AI Gateway の認証トークン（ローカルで実際に AI を呼ばない場合はダミー可）
- Secret の値はリポジトリやドキュメントに絶対に書かないでください。
- Vite 開発環境では Workers AI の `toMarkdown()` がローカルエミュレートされないため、HTML 抽出は HTMLRewriter の代替経路で動作します。

---

## 検証・ビルドコマンド

```powershell
npm run typecheck   # TypeScript 型チェック
npm test            # Vitest（workerd + ローカル D1 上で実マイグレーションを適用して実行）
npm run build       # クライアント・Worker ビルド + Service Worker ハッシュ更新
npm run check       # wrangler deploy --dry-run（本番反映は行わない）
```

その他の補助コマンド：
- `npm run db:migrate:local`：ローカル D1 へマイグレーション適用
- `npm run types`：`wrangler.jsonc` 変更後のバインディング型再生成
- `npm run icons`：`public/icon.svg` から PWA アイコン再生成
- `npm run extension:zip`：Chrome 拡張を `dist/extension/` にパッケージ化

---

## 本番運用・デプロイ

- 本番ドメイン：`https://linkshelf.0030514.xyz`（`wrangler.jsonc` のカスタムドメイン設定）
- Workers Builds の自動デプロイは接続していないため、`main` に push しても本番には反映されません。
- **デプロイ・本番 D1 マイグレーション適用・インデックスページ更新は、事前に確認したうえで手動実行します。**

```powershell
# 1. 未適用のマイグレーションがある場合のみ
npx wrangler d1 migrations apply DB --remote

# 2. ビルドとデプロイ
npm ci
npm run build
npx wrangler deploy
```

### Workers Secrets

| Secret 名 | 用途 |
|---|---|
| `SETUP_SECRET` | パスキー未登録時の初回登録用合言葉 |
| `ENCRYPTION_KEY` | D1 に保存する Gemini API キーの AES-256-GCM 暗号化鍵（32 バイト Base64） |
| `CF_AIG_TOKEN` | Authenticated AI Gateway 用の認証トークン |

### Cloudflare AI Gateway / Queues 設定メモ

- **AI Gateway**：Authenticated Gateway を有効にし、日次 Spend limit（既定 $2）を設定。ペイロードログと自動リトライは無効化（アプリ側ヘッダーでも `cf-aig-collect-log-payload: false` / `cf-aig-max-attempts: 1` を指定）。
- **Queues**：キュー名 `linkshelf-jobs`（batch size 1、最大同時実行 2、max_retries 2、DLQ なし）。D1 を永続的な回復元とし、毎時 Cron（`0 * * * *`）で重複整理・中断回収・未処理の最大 100 件再送と Web サムネイル補完（最大 20 件）を実行します。

---

## Chrome 拡張と iPhone 連携

- **Chrome 拡張**：`extension/` をビルド不要で `chrome://extensions` から「パッケージ化されていない拡張機能を読み込む」で導入します。設定画面で「Chrome 拡張用」トークンを発行して拡張のオプションに保存してください。詳細は [extension/README.md](extension/README.md)。
- **iPhone ショートカット**：アプリ内の `/guides/ios.html`（[public/guides/ios.html](public/guides/ios.html)）に手順を記載しています。
- **MCP 連携**：アプリ内の `/guides/mcp.html`（[public/guides/mcp.html](public/guides/mcp.html)）に Codex 等への登録手順を記載しています。

---

## ディレクトリ構成

| パス | 内容 |
|---|---|
| `src/server/` | Hono エントリポイント、アイテム・一覧・検索・重複整理・引用追記・タグ・リスト・MCP・キュー処理 |
| `src/server/ai/` | Gemini ネイティブ API（Gateway 呼び出し）、`usageMetadata` 検証、費用予約・精算、X 画像取得、AI 設定 API |
| `src/server/auth/` | パスキー（WebAuthn）、セッション、iOS PKCE 認可、レート制限、API トークン |
| `src/server/content/` | X（FxTwitter 等）・Web（HTML / PDF）・OG サムネイル取得 |
| `src/shared/` | URL 正規化・重複キー、タグ正規化キー、統合ロジック |
| `src/client/` | Preact 製 PWA（ホーム・詳細・タグ・リスト・検索・設定・ログイン）、文言定義 `strings.ts` |
| `migrations/` | D1 SQL マイグレーション（`0001`〜`0021`） |
| `extension/` | Manifest V3 Chrome 拡張 |
| `ios/` | iOS ネイティブアプリ |
| `public/` | PWA マニフェスト、アイコン、Service Worker テンプレート、静的ガイドページ |
| `scripts/` | ビルド補助、CPU ベンチマーク（`bench-content.mjs` / `bench-mcp.mjs`）、運用 SQL 等 |
| `tests/` | Vitest テスト（workerd + ローカル D1）およびブラウザ回帰テスト |
| `docs/` | 要件定義・画面設計・各段階の実装記録 |
| `migration/` | karakeep からの一回限り移行スクリプト（個人データは `migration/data/` に置き git 管理外） |

---

## ローカル CPU 計測（参考）

Cloudflare Workers 無料プランの CPU 上限（1 呼び出し 10 ms）を意識して設計しています。ネットワーク待ち・AI 応答待ちは CPU 時間に含まれません。

- `node scripts/bench-content.mjs`：本文取得・Markdown 変換・AI 処理（モック応答）のローカル CPU 計測
- `node scripts/bench-mcp.mjs`：MCP エンドポイント（`initialize` / `tools/list` / `tools/call`）のローカル CPU 計測

※ローカル計測では D1 エミュレータの負荷もプロセス CPU に含まれるため、本番の正確な CPU 消費はデプロイ後に Cloudflare ダッシュボードで確認します。
