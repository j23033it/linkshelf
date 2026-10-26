# 段階 4 実装報告（2026-10-26）

ブックマーク画面・検索・リスト管理・設定/ログイン画面と、そのための一覧・検索・分類・エクスポート API を実装した。commit・push・デプロイ・Cloudflare リソース操作・有料 AI API の実呼び出しは行っていない。`migration/data/` は読んでいない。

## 引き継いだ未コミット変更

前担当の作業ツリー（`migrations/0004_screens.sql`、`src/server/library.ts`、`src/client/{api,router,ui,browse,detail,account}.tsx`、`tests/library.test.ts` など）を確認し、API・テスト・画面部品はそのまま活かした。PC 表示を作り直す過程で `main.tsx`・`style.css`・`detail.tsx`・`strings.ts`・`ai-settings.tsx` を修正し、`stage4-local.html` はローカル確認用のセッショントークンを含んでいたため最後に削除した。`0004` は未コミットのまま、列追加に加えて一覧の複合インデックスを修正した。

## API

- `GET /api/items`：20 件、`created_at,id` カーソル、`tag` / `list` 絞り込み、`q` 検索。返す項目をカード用に限定し、本文・詳細要約は返さない。
- 検索：3 文字以上は FTS5 trigram、1〜2 文字は `LIKE` + `ESCAPE`。語を二重引用符で囲み、内部の `"` を `""` にするため、`"` `*` `NEAR` `AND` `OR` 括弧などは文字として扱う。全語 AND。300 文字・12 語まで。
- `GET /api/items/:id`：`detail_summary` JSON、引用、`thread_partial`、`fetch_status` / `fetch_error`、タグ・リスト、元 URL を返す。
- `DELETE /api/items/:id`、`PUT /api/items/:id/classification`、タグ一覧、リスト CRUD、`GET /api/export`。
- エクスポート API は 200 件ずつ、初回は最大 4 SQL・次ページは 1 SQL（いずれも認証クエリを除く）で返す。ブラウザが順番に取得し、明示的な許可リストの従来形式の JSON 1 ファイルにまとめる。設定・AI キー暗号文・トークンハッシュ・パスキー・セッション・AI の処理権/費用は含めない。
- すべて既存のセッションミドルウェアと完全一致 Origin チェックの下に置いた（テストで 401/403 を確認）。

### 手動分類の扱い

`tags_manual` / `lists_manual` を立て、**一度でも手動修正したアイテムは、以後の再要約で AI がタグもリストも変更しない**。手で外した分類も戻らない。AI の要約本文・タイトルは更新を続ける。再び AI に任せる UI/API は段階 4 では作っていない。手動で入れたリストは `added_by='user'`。この fail-safe 側の判断により、意図しない再分類は起きないが、分類を AI に戻すには将来フラグを解除する操作が必要になる。

## 画面

- URL：`/`、`/lists`、`/lists/:id`、`/tags`、`/tags/:name`、`/search?q=`、`/items/:id`、`/save`、`/settings`。
- スマホ：375〜430px。下部の浮いたタブバー、右の検索、その上の ＋。`safe-area-inset-bottom` と一覧末尾の余白を確保。詳細と保存シートではタブバーを出さない。
- タブレット/狭い PC（768〜1023px）：サイドメニュー + 一覧の 2 列。詳細は全画面レイヤー。下部ナビは出さない。
- PC（1024px 以上）：サイドメニュー + 一覧 + 詳細の 3 列。アイテム選択は画面遷移せず URL を `/items/:id` に置き換え、右列に詳細を出す。別のアイテムを選ぶと履歴を増やさず置き換える（Back で一覧へ戻る）。一覧のスクロール位置は URL ごとに保持する。
- 設定は PC で残り領域に最大 780px で中央寄せ。タグ・リストは中央列に収める。詳細本文は最大 740px。ホバー、Tab、Esc（ダイアログと ⋯ メニュー）を実装。
- 詳細：要点・要約・引用元・元タイトル・元 URL・取得本文。`fetch_error` は `strings.ts` の `fetchErrors` で日本語化し、`html_parse_limit` などの警告も表示する。AI 失敗コードも `errors` で日本語化する。
- 保存：URL だけ。重複は「保存済みです」と既存を開く。PC では中央ダイアログ。
- 設定：AI サービス/モデル/キー末尾4文字/接続テスト、単価、費用/件数のバー、停止/再開、トークン、パスキー、エクスポート、連携手順リンク。Google は未検証表示を維持。
- ログイン/初期設定：パスキーのみ。セッション失効時はログインへ戻る。
- 第三者の本文・引用・タイトル・Markdown はすべてテキストとして描画し、`dangerouslySetInnerHTML` は使っていない。
- 画面の日本語は `src/client/strings.ts` に集約した。AI を呼ぶ再要約・接続テストは確認ダイアログ + 処理中無効化。再開も費用が発生し得るため確認する。
- Service Worker はビルドごとのキャッシュ名で旧キャッシュを削除し、`SKIP_WAITING` 後に一度だけ reload する更新バナーを出す。API/MCP はキャッシュしない。
- `public/guides/ios.html` と `mcp.html` を追加（MCP は未実装であることを明記）。

## F-33 の判断

- iPhone 判定：User-Agent の `iPhone` / `iPod`。iPad は対象外。
- iPhone の X：canonical な `https://x.com/i/status/{ID}` のユニバーサルリンクを「X アプリで開く」に使う。iPhone 実機（PWA の standalone）では未検証。公開前に確認する。`twitter://status?id=` は未インストール時に何も起きず、standalone PWA からの挙動も検証できないため採用しなかった。
- PC・iPad・Android の X、および全端末の Web：元の URL を「ブラウザで開く」で開く。
- iPhone 実機での standalone ユニバーサルリンクは未検証（残課題）。

## 検証

- `npm run typecheck`：成功
- `npm test`：14 ファイル・278 テスト成功（引き継いだ 270 件 + 今回の 8 件）
- `npm run build`：成功
- `npm run check`：成功（`wrangler deploy --dry-run` のみ）
- ローカル D1 にサンプル 47 件・タグ・リスト・停止/失敗/未取得状態を用意し、AI は呼ばずに `npm run dev` で確認した。Chrome の CDP で以下を実行確認：
  - 375 / 768 / 1024 / 1280 / 1440px、ライト/ダークの主要画面
  - PC でアイテムを 2 回選択しても履歴が増えず、Back で一覧へ戻る
  - タグ一覧 → タグ別一覧 → 戻るでスクロール位置 700 が復元される
  - 保存済み URL の重複保存で「保存済みです」が出て、キューに新規送信しない
  - PC の X は元 URL +「ブラウザで開く」、iPhone UA の X は canonical +「X アプリで開く」
  - Esc で保存ダイアログとリスト編集ダイアログが閉じる。⋯ メニューも Esc で閉じる
  - 主要画面と操作中にページ例外・コンソールエラーなし
- スクリーンショット：`docs/design/screenshots/` に下記の 8 枚だけを残した。ログイン以外の 7 枚を今回ローカル D1 で撮り直した。残り 38 枚は git 管理対象外の `extra/` へ移動した
  `home-375-light.png`, `detail-375-dark.png`, `home-768-light.png`, `detail-1280-light.png`, `home-1280-dark.png`, `settings-1280-light.png`, `save-375-light.png`, `login-375-light.png`
- スクリーンショット撮影用の一時スクリプト・Chrome プロファイル・`stage4-local.html` はリポジトリ外/削除済み。

## 残る確認

- iPhone 実機（standalone PWA）で X のユニバーサルリンクが X アプリを開くか。`https://x.com/i/status/{ID}` を維持し、`twitter://` には切り替えない。
- 実パスキーでのログイン・追加登録、本番の Service Worker 更新、実ブラウザでのホバー/フォーカス表示。
- Chrome 拡張と MCP のツール実装は後続。MCP は現在 501 のスタブ。
- 本番デプロイ・D1/Queues/Gateway/Secret の設定は、ユーザーの了承後に司令塔が行う。


## レビュー指摘への修正（2026-10-26）

- 一覧の日時・ID を両方 DESC にした複合インデックスに変更し、カーソルを行値比較にした。タグの既存 `item_tags(tag_id,item_id)`、リストの既存 `(list_id,item_id)` 主キーを使う IN サブクエリに変更した。分類対象だけの並べ替えは残すが、全アイテムの相関走査は行わない。
- エクスポートを 200 件のページ API とブラウザの順次取得に変更した。開始時の最大 rowid をカーソルに持ち、通常の後続追加を除外する。書き出し中の更新・削除を隔離するトランザクションスナップショットではない。ブラウザのメモリはファイルサイズに比例する。失敗ページや同じカーソルの循環では止まり、部分ファイルはダウンロードしない。
- 一覧は変更操作の連打防止ロックを使わず、最新世代の読み取りを実行し、古い結果・エラーを無視する。スクロール位置と取得時刻を別に保持した。上部の「再読み込み」、非表示からの復帰、60 秒以上経過後の画面再表示で更新し、ポーリングは行わない。
- タグ・リスト・件数・使用量を App で共有した。分類変更と鮮度更新時だけ取り直し、詳細選択では取り直さない。再読み込みは分類取得失敗も回復する。詳細の分類編集も共有リストを利用する。
- 再要約・削除の失敗を詳細内に表示する。文言は既存の `strings.ts` を利用する。PC の 3 列表示では「戻る」を隠し、1023px 以下では表示する。F-33 の HTTPS リンクは維持し、iPhone 実機の standalone は未検証とした。

### SQL の前後比較

Python SQLite のメモリ DB に実マイグレーションと 10,000 件を投入し、パラメーター付き SQL の `EXPLAIN QUERY PLAN` と評価回数を測定した（クラウド未使用）。

- カーソル修正前：`MULTI-INDEX OR` → `SEARCH ... items_created_at` 2 経路 → `USE TEMP B-TREE FOR ORDER BY`。21 件を返すため 9,979 件を評価した。
- カーソル修正後：`SEARCH i USING COVERING INDEX items_created_at_id ((created_at,id)<(?,?))`。一時ソートなし、評価は 21 件。
- タグ・リスト修正前：`SCAN i USING COVERING INDEX items_created_at` + `CORRELATED SCALAR SUBQUERY` + 一時ソート。所属 1 件のため 10,000 件を評価した。
- タグ修正後：`SEARCH tags ... (name=?)` → `SEARCH it USING COVERING INDEX item_tags_tag_id (tag_id=?)` → `SEARCH i ... (id=?)`。評価は対象 1 件。一時ソートは対象集合のみ。
- リスト修正後：`SEARCH li USING COVERING INDEX sqlite_autoindex_list_items_1 (list_id=?)` → `SEARCH i ... (id=?)`。評価は対象 1 件。一時ソートは対象集合のみ。
- 回帰テストでは実際の一覧 API が発行した SQL を収集し、ローカル D1 の実行計画にカーソルの一時ソート・分類時のアイテム全走査がないことを確認した。両分類 + 同時刻カーソルも確認した。

### 追加検証

- `tests/library.test.ts`：1,307 件を実 D1 から 7 ページで完走、ページの上限・固定の SQL 数・後続追加の除外・カーソル検証・許可リスト、実 API の実行計画と分類付きページ送り。
- `tests/client-reads.test.ts`：遅い応答中の保存に相当する世代交代、古い失敗の無視、取得失敗からの復旧、60 秒の鮮度判定、復帰イベントの重複抑止、1,307 件の順次結合、途中失敗・カーソル循環での停止。
- `tests/browser-regression.ts`：実 Preact を fixture API で動かし、375 / 768 / 1280px の各幅で 11 項目成功。保存中の競合、共有分類の取得数、詳細切替、再要約/削除のエラー表示、復帰、60 秒後の再表示とスクロール復元、タグ/リスト取得失敗からの回復、HTTPS リンク、戻るボタンを確認した。実 AI は呼ばない。
- T3 preview は snapshot が 2 回 `Preview automation snapshot timed out after 15000ms.` となったため、専用の一時 Chrome プロファイルと CDP でローカル確認した。撮影用セッション・一時ファイル・Chrome プロファイルは最後に削除した。パスキーは作っていない。

- 実 API との画面接続では、ローカル D1 の 47 件を設定のボタンから JSON 1 ファイルとしてダウンロードし、トップレベルが `version,exported_at,items,tags,lists` だけであることを確認した。
- 実行コマンド：`npm run typecheck`、`npm test`（14 ファイル・278 件）、`npm run build`、`npm run check`（`wrangler deploy --dry-run` のみ）はすべて成功。`git diff --check` も成功。ブラウザ回帰・撮影・ダウンロードは一時 CDP スクリプトを `node` で実行し、検証用コードは `tests/browser-regression.ts` に残した。SQL の前後比較は Python `sqlite3` のメモリ DB で実行した。
