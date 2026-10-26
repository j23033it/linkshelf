# 段階 3 実装報告（2026-10-26）

現在の診断・推論・費用計上の仕様は末尾の「本番接続テスト後の診断と費用計上」を参照。途中のレビュー記録は修正前の履歴を含む。

AI 処理・費用制御・本文の Markdown 変換を実装し、非同期処理を Cloudflare Queues に統一した。commit・push・デプロイ・Cloudflare リソース操作・有料 AI API の実呼び出しは行っていない。`migration/data/` は読んでいない。作業開始時の未コミット実装を引き継いで変更した。

## キューと回復

- キューは `linkshelf-jobs` の 1 個。`JOBS` バインディングで同じ Worker が送信し、`queue()` で消費する。メッセージは `{type:"fetch"|"ai",itemId}`。
- 保存後の `waitUntil` はキュー送信だけを行う。本文取得成功後に AI メッセージを送り、手動再要約も AI を送る。取得と AI は別の呼び出しになり、残り時間の判定や短い本文専用の経路はなくした。AI の各 HTTP 呼び出しは、今回の診断修正で接続テスト 20 秒・キュー要約 30 秒に変更した（末尾参照）。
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
- karakeep の上限例外は `source=karakeep AND ai_runs=0` の最初の操作とその予備・修復のみで、見込み費用合計 1 USD の独立した総予算内に限る。後続の失敗再試行と手動再要約は通常制限。移行費用も使用量に含め、429 停止とアイテム累積最大 4 呼び出しは移行にも適用する。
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

## 主・予備と engy の追加（2026-10-26）

主と予備にサービス・モデル・AES-GCM 暗号化キーを個別に保存する設定へ拡張した。新規の既定は主 Google `gemini-3.1-flash-lite`（当初 3.5、2026-10-26 に変更）、予備 engy `deepseek-v4.1-flash-1017`。既存の `ai_provider` / `ai_model` / キー列は主として保持し、予備は「なし」も選べる。キーを未設定なら予備を呼ばない。接続テスト・キーの保存/削除には `?slot=primary|fallback` を付け、省略時は既存どおり主を使う。接続テストは個別の確認なので自動切り替えせず、両欄で共通の 3 回/分・20 回/時、費用・停止制限を使う。

### 判断した動作

- 主の HTTP 429、Google `RESOURCE_EXHAUSTED`、5xx、タイムアウト、ネットワーク障害だけ予備へ切り替える。401/403、400/402/413、入力過大、単価不明、出力検証失敗は切り替えない。Google のエラー本文は最大 16 KiB とし、401/403/413 を本文の status で回数制限に読み替えない。外部のエラー本文は保存しない。
- 主 429 の後は `settings.ai_primary_cooldown_until` を少なくとも 60 秒先に延長する。設定済みの予備があれば、その期間は他アイテムも予備から始め、期限後は主へ戻る。最初の費用予約 INSERT でも最新のクールダウンと選択した枠を原子的に検証し、古い設定から主を選んでいた場合は、試行回数を消費せず予備で予約し直す。予備が未設定なら従来の主の再試行を維持する。5xx・タイムアウト・ネットワーク障害ではクールダウンを入れず、次の処理は主を使う。すでに主の費用予約を済ませた並行処理は取り消さない。
- 主の 429 を含む切り替え前の失敗、および修復前の不正出力の精算は `trackOutcome=false` とし、連続 429 数を増減しない。最終結果で 1 回だけ更新する。予備 429、または主 429 の後に予備を予約できなかった場合だけ、その処理の 429 を 1 回数える。予備が 429 を返した次のアイテムではクールダウン中の予備直行でも 1 回数え、連続 2 回で従来の停止へ進む。予備成功は連続数を戻す。費用精算・usage 不明・予備 engy 402 の停止判定は途中の呼び出しでも維持する。個別の接続テストは予備を呼ばないため、テスト対象の 429 を従来どおり数える。
- 出力検証失敗では切り替えず、DeepSeek / engy だけ既存相当の修復を 1 回許す。主の修復で 5xx 等になっても予備へ進まない。最大は **1 operation = 主 1 + 予備 1 + 修復 1 の 3 呼び出し**。クールダウン中の予備直行は最大 2。初回・各手動再要約からは自動試行最大 3 回を含めて **1 アイテム累積最大 4 呼び出し**（`MAX_AI_CALLS_PER_ITEM`）。D1 の費用予約と同じトランザクションで `items.ai_call_count` を検証・加算し、呼べない場合は `ai_item_call_limit` で恒久失敗にする。予備を使った処理が許した修復後も失敗した場合は、その時点で `ai_retryable=0` とし、元の失敗理由を記録する。中断した予備処理の復旧でも自動再試行しない。手動再要約は回数をリセットするので、繰り返し手動で依頼した全期間の通算上限は設けない。
- 全呼び出しに別の費用予約を必要とし、失敗した主の不明費用は全額保持する。日次件数と karakeep 初回例外は同じ operation 内の予備・修復へ引き継ぎ、次の自動試行には例外を適用しない。例外には独立した総予算 **1 USD**（`MIGRATION_EXEMPT_BUDGET_USD`）を設け、例外で予約した見込み費用を `settings.migration_exempt_reserved_cost` に同じトランザクションで累積する。精算・日付変更・再開・手動再要約で予算を戻さない。次の予約が予算に入らない場合は通常の費用・日次制限へ戻す。同一 operation の途中でも初めて通常枠に移る呼び出しは日次枠を確保する。200 件では初回 operation の 3 呼び出しずつで上限外は **最大 600 回**、見込み費用によっては 1 USD でさらに減る。設定バージョン変更や停止を検知したら予備も予約できない。未知の usage / 確保額超過は修復・切り替え前に停止する。
- engy の 400 は形式等の設定エラーとしてアイテムを恒久失敗にし、`json_object` を外して呼び直す交渉はしない。402 も自動再試行・切り替えなし。予備 engy の 402 は後続で残高不足の呼び出しを繰り返すのを避け、`ai_payment_required` で全 AI を停止する。主 engy の 402 はそのアイテムの失敗にとどめる。予備 402 で失敗したアイテム自体の再処理は、残高確認と全体再開に加え、明示的な再要約が必要。

### engy と料金

`GATEWAY_ROUTES.engy` に `custom-engy/v1/chat/completions` と Bearer 認証を集約した。Cloudflare の [Custom Providers](https://developers.cloudflare.com/ai-gateway/configuration/custom-providers/) に slug `engy`、base URL `https://api.engy.ai` の登録が必要。直接 API へ迂回しない。登録・実接続は司令塔の作業とする。

[engy の公式資料](https://engy.ai/docs#turning-thinking-off)に従い、DeepSeek V4.1 用の `chat_template_kwargs:{thinking:false}` だけを送る。`reasoning_effort` は重複して送らない。モデルの自由入力は維持するが、別モデルの thinking スイッチ・単価・対応形式の確認は別途必要。`json_object` 対応は未検証で、アプリ側の全フィールド検証・修復 1 回を通す。usage は prompt/completion と `prompt_tokens_details.cached_tokens` を読み、知らない項目は既存どおり fail-closed。

engy の割引を前提にせず、既定単価と `cf-aig-custom-cost` は入力/書き込み 0.30・キャッシュ入力 0.006・出力 1.20 USD / 100 万トークン。Gemini 無料枠も既存の有料単価で見積もる。いずれも従来の条件内で単価を上書きできる。

### スキーマ・画面・文書

`0008_ai_fallback.sql` だけを追加した。settings と ai_model_prices を新しい CHECK 制約で作り直し、既存の全列・キー暗号文・単価・停止理由・回数・FxTwitter クールダウンをコピーする。未設定の主には Google の既定値を補い、予備設定・主クールダウンを追加。ai_usage に `service_slot` を追加し、旧記録は primary とする。レビュー反映で items に `ai_call_count`、settings に `migration_exempt_reserved_cost` を追加し、旧 usage の要約件数・例外費用を保守的に引き継ぐ。旧記録では精算前の見込み費用や過去の手動リセット境界が残っていないため、移行時は保存済み費用・累積件数を使う。新規の予約からは見込み費用を減額しない。**0001〜0007 と wrangler.jsonc は変更していない。** 本番適用は今回実施していない。本番では 0007 が未適用なので、司令塔は承認後に 0007・0008 を順に適用する必要がある。

設定画面に主・予備の 2 欄、各キー・単価・接続テスト、Google / engy の未検証表示、Google 無料枠の送信内容の注意、時間別の予備使用 operation 数を追加した。予備回数には失敗・クールダウン直行を含み、修復は重複計上しない。アイテム詳細への新しい欄は追加していない。サービス・モデルの未保存変更中は、その欄のキー・単価・テストを無効にし、保存を先に促す。

追加した strings のキー：`aiPrimary`、`aiFallback`、`aiFallbackNone`、`aiFallbackHint`、`aiGoogleFreeTierNotice`、`aiEngyUnverified`、`aiSaveServiceFirst`、`aiFallbackUsage`。errors には `ai_http_400`、`ai_http_401`、`ai_http_402`、`ai_http_403`、`ai_payment_required`、`ai_item_call_limit` を追加した。既存の値は変更していない。追加日本語は仮文言。

変更ファイル：`src/server/ai/{model,gateway,store,process,routes}.ts`、`src/client/{ai-settings.tsx,strings.ts}`、`migrations/0008_ai_fallback.sql`、`tests/{ai-fallback.test.ts,ai-fallback-migration.test.ts,ai-api.test.ts,setup.ts,env.d.ts}`、`vitest.config.ts`、`README.md`、`docs/requirements.md`（4.3 / 4.5 / 4.6 / データモデル）、`docs/design/screens.md`（⑦）、本報告。旧設定の移行確認専用のローカル D1 を Vitest に追加した。

### 検証と限界

- 主・予備の対応で追加したテストはレビュー反映後に計 56 件。`ai-fallback.test.ts` 46 件：主 429 → 予備成功、共有クールダウン・期限、5xx / timeout / network、400/401/402/403/413、RESOURCE_EXHAUSTED、未設定/壊れたキー/単価不明の予備、連続 429 停止、予備の予約・修復の予算不足、設定変更・停止・重複配信、operation 最大 3 回・アイテム累積最大 4 回、karakeep 初回、未知 usage、engy 400/402 を確認。
- 今回は 407 件から 12 件追加。修復前の精算が前処理の 429 を保持することと修復成功時のリセット、古い設定を読んだ並行処理の予備選び直し、予備未設定時の互換性、クールダウンで拒否した主の不要な費用停止防止、複数処理通算 4 回・最後の 1 枠の並行確保・5 回目の修復拒否、中断した予備処理の恒久失敗、移行予算の並行確保と精算・翌日での非返却、予算到達後の通常枠とキュー抑制、処理途中で通常日次枠が必要になることを検証。既存の最大 9 回テストは予備失敗後の終了・手動再要約リセットへ更新した。
- `ai-fallback-migration.test.ts` 1 件：0007 までの別ローカル DB に旧設定・単価・記録を入れて 0008 を適用し、保持・既定値・CHECK 制約を確認。`ai-api.test.ts` 追加 9 件：個別キー暗号化・last4・削除/サービス変更、engy 主と単価、入力検証、認証、個別接続テストと共通枠、主テスト 429 非切り替え、クールダウン解除を確認。
- `npm run typecheck`、`npm test`（21 ファイル・419 件）、`npm run build`、`npm run check` は成功。check は `wrangler deploy --dry-run` のみ。AI の実 API 呼び出し、Cloudflare 上の操作、commit / push / デプロイ、`migration/data/` の参照はしていない。
- 公式の Workers best practices / Custom Providers / engy の公開資料と、最新 workers-types `5.20261026.1` の D1 型を確認した。依存関係・ロックファイルは変更していない。
- 実際の AiSettings を使う一時 Vite ハーネス（通信はモックのみ）で、主 Google / 予備 engy、双方の未検証表示、無料枠注意、予備変更中の接続テスト無効化、設定保存後の再有効化を Chrome のアクセシビリティツリーで確認した。T3 preview snapshot が 2 回 `Preview automation snapshot timed out after 15000ms.` となったため Chrome に切り替えた。Chrome の screenshot は `Timed out after 5000ms waiting for CDP command Page.captureScreenshot.`、接続テストの確認ダイアログ操作も timeout。見た目・狭幅レイアウト・確認ダイアログ経由の完了は未確認（API テストは成功）。一時ハーネスとサーバーは撤去する。
- 残る確認は Google の既存互換経路と engy のカスタムプロバイダー登録・実際の `json_object` / usage。実接続で検証したとは扱わない。本番の無料 Workers CPU 上限について、今回の予備経路を含む追加測定はしていない。

## 本番接続テスト後の診断と費用計上（2026-10-26）

`faf639c` からの実装。Google の 8 秒 timeout と engy の `usage_unrecognized` を受け、再テストで原因の手がかりが分かるようにした。commit / push / デプロイ、Cloudflare の操作、AI API の実呼び出し、`migration/data/` の参照は実施していない。

### 診断情報

- 未知の usage は理由コードを従来どおり `usage_unrecognized` のまま保持し、項目パスだけを `AiError.unknownUsagePaths` → `settleUsage` → `ai_usage.unknown_usage_paths` に保存する。最大 16 項目・各 128 文字、ASCII 識別子のパスだけを許可。DB は JSON 配列・最大 2,200 文字の CHECK を持つ。危険な名前は省略しても停止する。値・本文・キーは保存しない。
- 接続テスト応答は `ok` / `reason` / `http_status` / `duration_ms` / `unknown_usage_paths`、失敗時には従来の `error` も返す。HTTP 状態は AI の応答でありアプリ API の 502 とは区別する。HTTP 応答前の timeout / network は null、ヘッダー受信後の本文 timeout は受信した状態を保持する。所要時間は Gateway 通信開始から本文の解析まで。呼び出し前の拒否は handler 開始からの時間と null を返す。
- API クライアントは失敗応答から安全な診断フィールドだけを `ApiError.aiTestResult` に残し、主・予備それぞれのテスト直下へ表示する。使用量画面は最新の usage 異常の項目パスを表示する。旧行や予約額の超過では項目パスが空になる。
- 実際の AI 呼び出しごとにサービス・モデル・HTTP 状態・所要時間・理由コードだけを JSON の `console.log` に出す。本文・キー・usage の値・アイテム情報は出さない。出力検証失敗や費用超過による停止も理由に反映する。wrangler.jsonc のログ設定は変更していない。
- `0010_ai_usage_diagnostics.sql` は診断用の列追加だけ。0001〜0009 と wrangler.jsonc は未変更。新 Worker の反映前に 0010 が必要。適用・デプロイは司令塔の承認後の作業として残す。

### Google の推論・経路・待ち時間

- [OpenAI 互換 API](https://ai.google.dev/gemini-api/docs/openai)と [generateContent の thinking 仕様](https://ai.google.dev/gemini-api/docs/generate-content/thinking)、[3.5 Flash-Lite の既定](https://ai.google.dev/gemini-api/docs/thinking)を確認した。`gemini-3.5-flash-lite` は thinking 有効・minimal が既定。3 系は完全無効化できないため、接続テスト・要約とも `reasoning_effort:"minimal"` を明示する。既定も minimal なので、これだけで timeout が解消するとは断定しない。3.1 Flash-Lite も minimal、2.5 Flash / Flash-Lite は none、無効化できない 2.5 Pro は low。未知の Google モデルには一律指定しない。extra_body / thinking_budget と併用しない。
- [Cloudflare Google AI Studio](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/) は provider base `.../google-ai-studio` と native `generateContent`・`x-goog-api-key` を文書化。Google の OpenAI 互換資料は `/v1beta/openai/chat/completions` と `Authorization: Bearer` を文書化している。既存経路はこれらの組み合わせで、明らかなパス誤りは資料から特定できなかった。ただし Cloudflare はこの組み合わせを明記しておらず、native と同じ認証だとも言えない。経路変更や native adapter 追加は行わず、本番未検証の表示を維持する。別の Cloudflare OpenAI REST endpoint へも切り替えない。
- 接続テストは 1 回 20 秒、キューの要約は 1 回 30 秒へ変更。Gateway と AbortSignal の両方に同じ値を設定し、本文読み取りも含める。最大 3 回の要約通信は 90 秒で既存の 120 秒 lease 内。[Workers](https://developers.cloudflare.com/workers/platform/limits/) の HTTP waitUntil は応答後・切断後 30 秒、[Queues](https://developers.cloudflare.com/queues/platform/limits/) の wall time は 15 分。待ち時間は CPU 時間に含まれないが、無料 Workers の CPU 上限への追加実測はしていない。Gateway の 1 attempt と既存の試行上限は維持する。timeout 時は無料枠の 0 円または有料の予約額全額を uncertain のまま保持する。

### 費用計上と engy usage

- Google は専用の `google_free_tier` ポリシーとして 0 円で計上する。任意の 0 単価を許す緩和にはしていない。費用予約・精算・上限・Gateway の 4 単価を 0 にし、費用上限 0 でも無料枠は予約できる。日次件数・1 アイテム最大 4 回・接続テスト 3 回/分・20 回/時・429・未知 usage 停止は引き続き有効。トークン数も保存する。
- **Google に請求先アカウントを紐付けると実際には課金されるが、無料枠の設定ではアプリの集計には入らない。** Google 欄には無料枠 / 保存済み有料単価の状態と、この注意を追加。無料枠用の接続テスト説明・確認文も追加した。既存 strings の値は変えていない。
- `modelPrice` は保存された上書きを先に検証する。有料の Google 上書きも入力/書き込み/出力が 0.001 以上の通常規則を使い、不正な上書きから無料枠へ逃がさない。既存の単価上書きはすべて保持する。司令塔が確認した本番 ai_model_prices は 0 行のため、組み込み値の変更だけで反映でき、単価のための移行 SQL は不要。
- [engy 料金ページ](https://engy.ai/pricing)で `deepseek-v4.1-flash-1017` の入力 0.03・出力 0.12・キャッシュ入力 0.006 USD / 100 万トークンを確認した。書き込みは入力と同じ 0.03 を使う。Gateway にも同じ単価を渡す。DeepSeek 直結の単価は変えない。
- [engy docs](https://engy.ai/docs)には `usage.prompt_tokens_details.cached_tokens` の説明はあるが、chat の usage 全体や `cost` / `total_cost` の仕様を確認できなかった。無視する項目は `IGNORED_USAGE_FIELDS` の完全一致リストとして明示したが、今回は全サービスで **空**。金額という名前の推測だけでは許可しない。新しいトークン項目は 0 でも停止する。金額の値は保存せず、設定単価の計算にも使わない。再テストで記録されるパスと非トークン項目である根拠を確認した後に、必要な項目だけ許可する。

### 検証

- `npm run typecheck`：成功。
- `npm test`：24 ファイル、448 件成功（既存 419 件から 29 件追加）。途中の 1 回は Vitest の Cloudflare pool 起動が `fetch failed` / `bad port` で失敗した。再実行は全件成功。テストの設定・しきい値を緩めて回避していない。
- `npm run build`：成功。
- `npm run check`：成功。`wrangler deploy --dry-run` のみで、実反映なし。
- `git diff --check`：成功。
- 新規テスト：`ai-diagnostics.test.ts`（8 件）、`ai-pricing.test.ts`（9 件）、`client-ai-diagnostics.test.ts`（3 件）。既存 `ai-api.test.ts` に診断・無料枠・timeout 9 件を追加。`ai-processing.test.ts` に未知パス保存・ログの確認を追加。`ai-fallback.test.ts` の単価と予備予算不足の境界額を新仕様に合わせた。
- `browser-ai-diagnostics-regression.ts` は実際の AiSettings + API クライアントに全通信 fixture を渡し、停止からの再開・成功・非 2xx 失敗・項目パス・キー非表示・連打防止・Google の費用表示を最終 8 条件で確認。T3 preview evaluate の幅 1,279 px で初期 7 条件を確認し、Google 表示を追加した最終版は viewport 427 px / 内容幅 374 px で確認して横はみ出しなし。snapshot は 2 回 `Preview automation snapshot timed out after 15000ms.` で画像を取得できず、スクリーンショットでの見た目は未確認。ブラウザーのテスト用タブと dev サーバーは終了した。

変更ファイル：`src/server/ai/{model,gateway,store,process,routes}.ts`、`src/client/{api.ts,ai-settings.tsx,strings.ts}`、`migrations/0010_ai_usage_diagnostics.sql`、`tests/{ai-diagnostics.test.ts,ai-pricing.test.ts,client-ai-diagnostics.test.ts,browser-ai-diagnostics-regression.ts,ai-api.test.ts,ai-fallback.test.ts,ai-processing.test.ts}`、`README.md`、`docs/requirements.md`（4.6）、`docs/design/screens.md`（⑦）、本報告。

### 本番で確認する点

1. 承認後に 0010 を適用してから新 Worker を反映する。単価上書きは変更せず、無料枠表示・engy 単価を確認する。
2. 設定画面の「再開」で usage_unrecognized を解除できる。再開は backlog をキューへ送り、予備の費用が発生する可能性がある。旧 usage と確保済み費用は消さない。
3. Google の接続テストを 1 回行い、reason / HTTP 状態 / duration_ms を確認する。0 円計上でもトークン数とテスト枠が増えること、主以外を自動テストしないことを確認する。再 timeout なら応答前（null）か Gateway の HTTP エラーかを区別し、経路・認証の本番動作は別途確認する。
4. engy は未確認の usage が再び返れば、安全側に停止する。そのときの unknown_usage_paths だけを共有し、値や本文やキーは共有しない。cost 系も仕様を確認するまでは無視しない。
5. wrangler tail でサービス・モデル・HTTP 状態・時間・理由の 5 項目だけを確認する。今回この操作自体は実施していない。

## 本番の接続テストを受けた修正（2026-10-26）

本番の再テストで Gemini は成功（HTTP 200・8,501 ms）、engy は HTTP 200 だが `usage.completion_tokens_details.reasoning_tokens` が未知の項目として停止した。OpenAI 形式の標準の項目なので、engy・DeepSeek でも既知として受け入れる。`completion_tokens` の内数として扱い、内数になり得ない値なら上乗せ、`total_tokens - prompt_tokens` が大きければそれを出力にする（多めに数える側）。`cost` など他の未知の項目では引き続き停止する。

本番で Gemini 3.5 Flash-Lite は要約が 30 秒で時間切れ、2.5 Flash-Lite は 404 だったため、主の既定を `gemini-3.1-flash-lite`（無料枠・推論 minimal）にした。接続テスト 2.1 秒、保存から要約完了まで 16 秒で、Gemini が要約した。Google と engy の「未検証」表示は削除した。
