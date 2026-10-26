# 段階 3 実装報告（2026-10-26）

AI 処理・費用制御・本文の Markdown 変換を実装し、非同期処理を Cloudflare Queues に統一した。commit・push・デプロイ・Cloudflare リソース操作・有料 AI API の実呼び出しは行っていない。`migration/data/` は読んでいない。作業開始時の未コミット実装を引き継いで変更した。

## キューと回復

- キューは `linkshelf-jobs` の 1 個。`JOBS` バインディングで同じ Worker が送信し、`queue()` で消費する。メッセージは `{type:"fetch"|"ai",itemId}`。
- 保存後の `waitUntil` はキュー送信だけを行う。本文取得成功後に AI メッセージを送り、手動再要約も AI を送る。取得と AI は別の呼び出しになり、残り時間の判定や短い本文専用の経路はなくした。AI の各 HTTP 呼び出しのタイムアウトは 8 秒。
- `max_batch_size=1`、`max_batch_timeout=0`、`max_concurrency=2`。取得と AI を同じキューで扱い、1 呼び出しの CPU に複数件の変換を積まない。キュー経由の有料 AI 呼び出しを最大 2 に抑える。HTTP からの接続テストは別枠で、全体の 1 分 3 回・1 時間 20 回の上限を設ける。DeepSeek の出力修復は同一処理内で逐次 1 回だけ行う。
- `max_retries=2`、`retry_delay=60`。通常は初回を含む 3 配信。一時失敗は明示的に `message.retry({delaySeconds})`（通常 60 / 120 秒）、恒久失敗と上限到達は ack。アプリの取得・AI の合計 3 回という上限は D1 に保持し、配信回数や再送でリセットしない。取得の試行は claim 時、AI は失敗時・中断の回収時に数える。
- D1 の取得 claim と AI claim を維持した。取得済み本文は重複配信で取り直さず、実行中の claim は奪わない。AI の費用予約と claim は原子的。保存用 SQL も claim を条件にし、古い応答では上書きしない。
- 入力過大・単価不明・分類情報の過大などは `status=failed,ai_retryable=0`。取得の恒久エラーは `fetch_retryable=0`。回数を偽って 3 にするのではなく、自動再試行の可否で区別する。新しい手動再要約は AI の回数と可否を戻す。pending・自動再試行待ちへの再要約は既存の依頼として扱い、回数や送信日時を変えない。
- 全体の停止・設定不足・日次上限では ack し、試行回数を増やさない。未処理状態は D1 に残し、`job_enqueued_at` を空にする。これによりキューの 24 時間保持を超えても処理対象は消えない。Cron は停止・日次上限の対象を除外し、解除後や日本時間の翌日から送る。費用停止は手動再開が必要で、使用記録は消さない。
- Cron は `0 * * * *` の 1 個。取得も AI も実行せず、古い claim・予約を回復して最大 100 件を 1 回の `sendBatch` で送る。取得は 60 秒、AI は 2 分を中断判定に使う。回収件数も各最大 100。予約の不明費用は `uncertain` として保持する。
- `job_enqueued_at` を D1 の原子的 UPDATE で確保し、同時の再送処理が同じ候補を選ばないようにした。送信失敗は日時を空に戻し、正常送信後は 24 時間経過した未処理分を次の Cron で再送する。実行中の CPU 強制終了は古い claim の回収対象になる。
- `/resume` は停止を解除した後、同じ `requeuePending(env,limit?,now?)` で最大 100 件を送る。残りは次回以降の Cron。段階 7 の移行スクリプトは取り込み後にこの関数を最大 100 件ずつ呼べる。通常の 200 件移行を Cron の間隔で直列処理する制約はない。
- DLQ は作らない。D1 の未処理状態・回数・エラーを回復元にし、別のキューの管理と追加操作を避ける。`job_leases` は削除した。

[公式料金](https://developers.cloudflare.com/queues/platform/pricing/)では無料プランは 1 日 10,000 操作、[保持期間](https://developers.cloudflare.com/queues/platform/limits/)は 24 時間。小さいメッセージは write/read/delete で通常 3 操作。取得と AI で 1 件 6 操作なので、再試行・回復分を除いて 1 日約 1,666 件、200 件で約 1,200 操作。再要約だけなら 3 操作。遅延再試行は read、送り直しは新しいメッセージ分が加わる。`sendBatch` もメッセージごとの操作数は減らさない。無料枠上限で送信等が失敗しても D1 の対象は残り、後日回収できる。

## レビュー指摘への対応

1. `src/server/ai/store.ts:67`：`gateway_429` の停止理由と streak は `/resume` まで保持する。実行中だった通常処理の成功・費用超過の精算でも `cost_limit` へ下げない。通常処理を保留し、移行側の 429 を 2 回精算した後で通常処理を完了させる回帰テストを追加した。
2. `src/server/content/web.ts:59` と `:234`：変換前に画像署名（PNG/JPEG/GIF/WebP/AVIF/BMP/ICO/CUR/TIFF）、制御文字を含むバイナリ、SVG、HTML として不自然な先頭を拒否する。拒否は変換・代替抽出の catch の外。偽装された `text/html` のテストでコンバーターが呼ばれないことを確認した。PDF は署名確認、HTML/PDF の埋め込み画像・OG 画像は変換無効。
3. `src/server/ai/process.ts:31`、`src/server/jobs.ts:67`：恒久的な処理不能は `ai_retryable=0` にして再選択から外す。設定・日次上限・停止による見送りは可否を維持する。先頭の入力過大アイテムを外して後続を 1 件の再送で選べること、単価不明で失敗したものを繰り返し選ばないことをテストした。
4. `src/server/ai/gateway.ts:22`：DeepSeek の要約と接続テストで `thinking:{type:"disabled"}` を明示する。[公式仕様](https://api-docs.deepseek.com/guides/thinking_mode/)の既定有効を避ける。通常要約・接続テストを検証した。
5. `src/server/ai/gateway.ts:7`：経路・認証ヘッダー名・接頭辞を `GATEWAY_ROUTES` に集約した。Google の推定 OpenAI 互換経路は実 API 未確認のまま。[公式例](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/)は native 経路と `x-goog-api-key` であり、native 化には入出力の変換も必要。README と `src/client/strings.ts:21` に未検証と明記し、設定画面 `ai-settings.tsx:53` のサービス選択直後に出す。

## 第 2 回レビュー指摘への対応

1. `model.ts`・`gateway.ts`・`store.ts`・`routes.ts`・`0003`：キャッシュ書き込み単価を追加した。`gpt-6-luna` は 0.125 USD / 100 万トークン（[公式料金](https://developers.openai.com/api/docs/models/gpt-6-luna)、既定の書き込みは入力の 1.25 倍）。Google/DeepSeek は入力と同額を既定値にする。予約は入力全体に入力/書き込みの高い単価を適用し、精算では `cache_write_tokens` を書き込み単価で数える。入力 4,000 がすべて書き込み・出力 100 の再現例は $0.00055。Gateway の `per_cache_write_token` も追加した。キャッシュ無効化には頼らない。未知の usage の扱いは第 3 回レビューで下記の停止方式に改めた。設定画面の保存・表示と使用量にも反映した。
2. 入力/出力/書き込み単価は有限な 0.001〜1,000,000 USD / 100 万トークン、キャッシュ入力は 0 以上かつ入力以下を必須にした。DB CHECK、設定 API、保存済み単価の読み出しと Gateway 呼び出し直前で検証する。下限内で組み込みより安くすることは可能。通常処理・接続テストは費用上限または日次上限 0 で呼ばない。既存の karakeep 初回例外は維持する。
3. 再要約の pending・自動再試行待ちは 202 の既存受付として扱い、回数リセットも送信もしない。新規依頼だけ日時を空にし、`enqueueJob()` は日時が空または 24 時間以上前のときだけ原子的 UPDATE で送信権を得る。Cron と直接送信が同じ条件を使う。5 並列の再要約と再試行待ちへの連打、送信日時が空の再試行待ちを検証した。
4. `toMarkdown()` 失敗後の HTML 代替抽出が空なら `html_parse_limit` などで上書きせず `markdown_failed` を維持する。同じ合計 3 回以内で再試行し、復旧後の成功と 3 回打ち切りを検証した。
5. 接続テストの費用予約 INSERT に、利用者全体の直近 1 分 3 回・1 時間 20 回の条件を追加した。予約済み・失敗・費用不明も枠に含める。複数タブ相当の並行要求で上限を守り、時間窓が過ぎると枠を使える。キュー同時実行数の外にあっても連打で無制限に API を呼べない。
6. `jobs.test.ts` で費用停止/429停止/設定未完了/日次件数到達を直接設定し、Cron を 5 回動かして `send`/`sendBatch` がともに 0 回であることを検証した。24 時間以内は直接送信・Cron とも再送しない。karakeep 初回だけ費用停止で送信し、429停止では送らず、2 回目以降には例外を適用しないことも明示した。

追加した回帰テストは `ai-model.test.ts`（書き込み精算・高い単価での予約・各社未知 usage・単価検証）、`ai-api.test.ts`（単価 API/DB、接続テストの予約と Gateway ヘッダー・0 上限・停止・並行制限・再要約重複）、`ai-processing.test.ts`（20回/時の原子的制限・時間窓・旧不正単価の実行時拒否・要約の予約と精算）、`jobs.test.ts`（Cron 無送信・移行例外・直接送信の保持期間/競合・変換障害の再試行）。すべてローカル D1 とモックを使う。

## 第 3 回レビュー指摘への対応

1. `src/server/ai/model.ts`・`store.ts`・`process.ts`・`routes.ts`：usage を既知の項目に限定した。未知の項目は `usage_unrecognized` とし、確保額全額を `uncertain` で保持して停止する。既知の usage でも計算額が確保額を超えれば、同じ D1 トランザクション内で確保額を保持して停止する。入力見積もりの外れも対象。停止理由は `/resume` まで成功・429・費用停止で弱めず、移行初回と接続テストも止める。DeepSeek の出力修復や要約保存へ進まない。入力見込み 4,000・最大出力 1,800 の確保額 $0.0014 に未知の `new_tokens=4000` が来る再現例、正常な入力/出力の超過、各社の未知項目、停止理由と確保額の保持、明示的な再開をローカル D1 とモックで検証した。
2. `src/server/content/index.ts`・`jobs.ts`：変換失敗後の本文が空でも、既存メッセージを retry する間は `job_enqueued_at` を保持する。取得成功から AI への引き継ぎ、恒久失敗・試行上限での ack、Queues の最終配信（`max_retries=2` に対する `attempts>=3`）で解除する。予期しない例外も最終配信まで保持する。Markdown 再試行待ちの `requeuePending()` が 0 件、直接送信も増えないこと、復旧・3 回打ち切り、配信回数だけが先に尽きた場合の回収を検証した。[Queues の再試行仕様](https://developers.cloudflare.com/queues/configuration/batching-retries/)に合わせた。

## AI・費用・本文の契約

- 本文がなければ要約しない。入力は本文・引用を合わせて先頭 12,000 UTF-16 単位。引用ありは本文 9,000 まで、残りを引用に使う。タグ最大 500、リスト最大 100、リクエスト見込み入力は最大 70,000 トークン。
- JSON の全フィールド・余分なフィールド・要点数・タグ数・既存リスト ID を検証する。タイトル 40、要点 160、本文 400、タグ名 64 の Unicode 文字数で切り詰める。本文 200〜400 は生成指示の目安で、200 未満だけで追加の有料呼び出しはしない。
- `detail_summary` は `{points:string[],summary:string}` の JSON TEXT。本文・引用・Markdown を HTML として挿入しない。既存タグを優先して新規タグは 1 個まで。AI のリスト所属だけを置き換え、利用者の所属は残す。移行初回のタグ所属は維持する。
- 費用予約はリクエスト JSON の UTF-8 バイト数 + 1,024 を入力見込みにし、入力/キャッシュ書き込みの高い単価と最大出力 1,800（テスト 64）で確保する。設定バージョンも照合する。usage 不明・中断・タイムアウトでも 0 円にせず見込みを残す。
- 日次件数は日本時間の 0 時区切りで、失敗・処理中を含む操作単位。DeepSeek の修復と接続テストは件数に追加しないが費用には含める。
- karakeep の上限例外は `source=karakeep AND ai_runs=0` の最初の操作とその修復のみ。後続の失敗再試行と手動再要約は通常制限。移行費用も使用量に含め、429 停止は移行にも適用する。
- Gateway は認証必須、payload ログとキャッシュを無効化し、`cf-aig-max-attempts:1` と `cf-aig-no-wholesale:true` を指定する。入力・キャッシュ入力・キャッシュ書き込み・出力の単価を `cf-aig-custom-cost` に渡す（書き込みは `per_cache_write_token`）。
- HTML 1 MiB、PDF 2 MiB、保存本文 30,000 単位。メタ情報は先頭 8,192、HTML の失敗時代替抽出は先頭 64 KiB・32 イベント。変換失敗後に代替本文が空なら一時失敗を維持する。ローカルは AI バインディングを除いて最大 128 イベントの抽出。本文が後半にある場合などは欠落し得る。

## スキーマと文書

未コミットの `0003_ai_processing.sql` を更新した。items に claim/start/run count、`ai_retryable`・`fetch_retryable`・`job_enqueued_at`、settings に config version / pause reason / streak、ai_usage に cache-read/write / unknown tokens / operation / purpose / reservation state / exemption / error、`ai_model_prices` と索引を追加する。0001・0002 は変更しない。旧 settings の単価列は未使用のまま互換のため保持する。

README、requirements（F-27・構成・無料枠・データモデル）、screens を更新した。旧待ち時間判定と Cron の実処理の方針は残していない。キューの実体の作成は司令塔がユーザーの了承後に行い、README に手順を記載した。すでに旧版 0003 を適用した使い捨てローカル DB には、改訂版の再適用だけでは新しい列が入らないため、再構築またはローカル専用の調整が必要。既存 DB は今回変更していない。

## CPU 測定

`node scripts/bench-content.mjs` を拡張し、実際の `processItem` を最初から最後まで測った。設定・アイテム取得、入力生成、鍵の AES-GCM 復号、予約、Gateway 応答処理、検証、精算、保存 SQL 準備を含む。外部 AI と Markdown 変換はモック。ローカルの isolated workerd プロセスの user+kernel CPU を Windows のカウンターで計測する。セットアップ・fixture キーの暗号化・migration・warmup は計測外。

- D1 モック（実際の SQL 準備と snapshot 読み取り、書き込みは省略）1,000 操作：OpenAI 100 タグ/20 リスト **0.250 ms**、DeepSeek 修復あり **0.313 ms**。500 タグ/100 リストでは **0.484 / 0.563 ms**。SQL はそれぞれ 17 / 23 文。
- ローカル D1・FTS の実行を含む 100 操作：OpenAI 100/20 **8.750 ms**、DeepSeek 修復あり **12.500 ms**、OpenAI 500/100 **10.625 ms**。これは同じプロセスで動く DB エミュレーターも含む合計で、課金対象の Worker CPU とは切り分けられない。
- HTML の変換成功 **2.344〜4.375 ms**、失敗後の代替抽出 **2.031〜4.688 ms**、バインディングなし **1.094〜2.656 ms**。PDF 1/2 MiB **1.875 / 3.125 ms**。詳細な組み合わせは README。

batch size は 1 を採用した。モック DB の AI 全体は軽いが、重い本文変換と重ねない。CPU はネットワークや DB の待ち時間を含まない。測定値は平均で、binding transport・本番の起動・認証は含まれず、本番 10 ms を保証する値ではない。ローカル D1 合計が 10 ms を超えるケースを Worker CPU 内の値として扱わないこと。

## 検証

- `npm run types`：成功、`JOBS` を含む型を再生成。
- `npm run typecheck`：成功。
- `npm test`：12 ファイル、249 テスト成功（第 2 回レビュー修正後）。キューの成功・一時失敗の遅延再試行・恒久失敗の ack・取得と AI の重複配信・停止/日次上限/設定不足、Cron の漏れ/保持切れ/中断/件数上限/同時選択、resume・再要約・送信失敗時の保存保持、指摘 1〜4 を含む。
- `npm run build`：成功。
- `npm run check`：成功。`wrangler deploy --dry-run` のみ。出力に `env.JOBS (linkshelf-jobs) Queue` を確認した。
- `node scripts/bench-content.mjs`：成功。調整中は `ai` / `mockdb` / `markdown` の部分実行も行った。
- `npm run dev`：ローカルで起動し、通信をモックした一時ハーネスで実際の AiSettings を表示。Google の未検証表示と OpenAI に変えたときの非表示を Chrome で確認。T3 preview は snapshot が 2 回 `Preview automation snapshot timed out after 15000ms.` を返したため切り替えた。タブ、ハーネス、サーバーは片付けた。
- 第 2 回レビュー修正後も `npm run typecheck`・`npm test`（249 件）・`npm run build`・`npm run check` はすべて成功。check は dry-run のみ。
- 第 3 回レビュー修正後も `npm run typecheck`・`npm test`（12 ファイル・263 件）・`npm run build`・`npm run check` はすべて成功。接続テストの正常系モックは入力 1,000・出力 10 に直し、確保額を超える応答は別の異常系テストで確認した。check は `wrangler deploy --dry-run` のみ。`git diff --check` も成功。
- 書き込み単価の画面確認：一時ローカルページで実際の AiSettings を描画し、OpenAI の既定値 0.125、0 を入力したときのブラウザ検証（0.001 以上）、0.15 のモック保存と再表示を Chrome で確認。T3 preview は `Preview automation snapshot timed out after 15000ms.` が 2 回続いたため切り替えた。一時ファイル・タブ・開発サーバーは片付けた。
- `git diff --check`：成功。LF/CRLF の Git 通知はあるが空白エラーはない。

## 司令塔へ残す確認

- ユーザー了承後のキュー作成、D1 への改訂版 0003 適用、Gateway / Secret 設定とデプロイ。本タスクでは実施していない。
- Google の実 Gateway 経路・認証・構造化出力・usage、各社の指定モデルと料金表の実運用確認。Google は推定互換経路を維持しており、動作保証しない。
- toMarkdown の埋め込み画像無効化と実 Neurons 消費の確認。公開資料は画像変換による追加費用を説明しているが、全 HTML/PDF が絶対に課金されないことの実測は未実施。
- 本番の consumer CPU と運用時の Workers / D1 / Queues 無料枠を観測する。費用予約は保守的な見込みで、外部プロバイダーの請求保証ではない。
- 再送は通常最大 100 件/時。大きな停止復帰の残りは後続の Cron へ回る。既にキューに送られたものは消費を進めるので、通常の一括移行処理の速度制約にはならない。
