# 段階7: karakeep移行

## 変更と判断

- `migration/import-karakeep.ts` は展開済みJSONを読み、dry-runまたはSQL生成だけを行う。Node 24のTypeScript実行を使い、URL正規化は `src/shared/url.ts` を直接importする。型検査にmigrationのTypeScriptを含めた。
- `extract-karakeep.ps1` は新しい `migration/data/` 配下へ固定名JSON4個だけを取り出す。ZIPの任意パスやassets・実行ファイルは展開しない。
- HTMLは既存の正規表現やブラウザDOMを使わず、オフラインのHTMLパーサーparse5でテキスト化する。head/script/style/template等を除外し、entityを復号する。外部取得・スクリプト実行はない。parse5は移行用devDependencyで、Workerのbundleには入らない。
- canonical URLの重複は最古の保存日時を残し、所属を統合する。IDは名前空間付きSHA-256から決定的なUUID形式を作る。SQL値は引用符を二重化し、NULと不正数値を拒否する。1文95KB、1ファイル40文/250KBで上限を検査する。超過は生成前に停止する。D1の[100KB/文の上限](https://developers.cloudflare.com/d1/platform/limits/)に余裕を持たせた。
- `INSERT OR IGNORE` とcanonical URLのUNIQUEで再実行を安全にし、処理済み本文やAI状態を上書きしない。タグは未使用のものも作成し、所属はcanonical URLとタグ名で既存IDへ結ぶ。入力の同名リストは変換時に拒否し、DBの同名リストが2件以上なら先頭の検査SQLで書き込み前に止める。1件ならそのIDを再利用し、設定と所属を同じ一意のIDで確認する。リスト所属は `added_by=user` とする。
- 取り込み途中にCronが走っても未完成の分類をAIに渡さないよう、新規行は `karakeep_import_staged` マーカーと両retryableフラグ0で入れる。全所属を挿入した後に対象IDだけを解放する。再実行では既存処理状態をリセットしない。
- Xのdescriptionは仮の `content_text` とし、取得成功で置換する。最終失敗時は説明文を残して `fetch_status=done,fetch_error=karakeep_description_fallback,thread_partial=1` にし、既存のAIキューへ渡す。説明文なしなら本文なしのまま失敗する。途中中断の回収でも代替本文を使える。
- 起動は新API `POST /api/settings/ai/migration/requeue`。既存のセッション認証・完全一致Originに加え、0006のsettings列で全体60秒に1回の原子的な回数制限を行う。`limit` は1〜25の整数。`requeuePending` のsourceフィルターで移行分だけを送り、停止理由を解除しない。`/resume` 反復では429等の停止まで消すため、この用途には使わない。画面の追加やAPIトークンの権限拡張はしない。
- キューは同時実行2を維持する。`requeuePending` は移行Xの取得だけに5秒刻みの `delaySeconds` を付ける（25件なら0〜120秒）。同時開始を分散するための値で、手動API・Cron・再開に共通。Web・AIは対象外。手動起動は25件以下、少なくとも2分ずつ空け、最後の取得状況も確認する。同時実行は[QPS制限ではない](https://developers.cloudflare.com/queues/configuration/consumer-concurrency/)。Cronは従来どおり最大100件で、スレッド内やバッチ間を含む厳密な全体QPS制限ではない。
- `0007_fx_cooldown.sql` で `settings.fx_cooldown_until` を追加する（本番適用済みの0006は変更しない）。FxTwitterの429・5xxで共有期限を少なくとも15分先に延長し、ステータス・スレッド・祖先の各HTTPリクエスト前にD1で確認する。通常保存にも効き、期限中はX全体を止める。Webは継続する。停止待ちは `retry` で期限まで遅らせ、取得回数を戻す。代替サービスや仮本文でAIへは進めない。Queuesの配信回数は増えるため、最終配信では送信マーカーを解放して期限後にCronが回収する。Cronも期限中のXを選ばない。すでに送信したHTTPリクエストは停止できない。15分は短時間の連続再送を避けるための固定値。実負荷は本番承認後に観察する。
- 初回の `source=karakeep,ai_runs=0` の例外は既存の予約処理を使う。費用・日次枠だけを免除し、429/使用量不明停止は維持する。AIを呼ぶ処理は移行スクリプト/APIに追加しない。
- 移行元タグの保護は費用免除から独立させ、`source='karakeep' AND processed_at IS NULL` で初成功まで維持する。失敗後の通常枠の自動再試行では元タグにAIタグを追加し、成功後の再要約では通常どおり置き換える。`tags_manual=1` は初成功の前後とも所属を変えない。

## 確認方法

`verify-karakeep.ts` は生成された確認SQLを使い、入力の全アイテムの存在・保存日時・種別、全タグ・所属・リスト設定、URL重複を照合する。件数と不一致数のみを表示し、不一致なら終了コード1。保存日時の全件照合で表示順の保存を確認する。`check-admission.mjs` は生成SQLを一時D1に読み、既存のキュー選択と費用予約を実行する。実DB・キュー・ネットワーク・APIキーは使わない。

架空データのVitestは正規化・重複・最古日時・所属統合・タイトル選択・HTML抽出・SQL注入・再実行・段階的な解放、Xの取得失敗/成功/中断、認証・Origin・全体の回数制限、25件上限・他sourceの除外・重複送信抑止、初回予約免除と2回目/429停止を確認する。追加の回帰検証は、初回要約失敗→通常枠で成功→再要約と手動タグ優先、同名リストの取り込み前停止・ID再利用・設定と所属の分裂検出、移行Xだけの5秒刻み遅延、429/503の共有停止・期限内の呼び出し抑止・期限後の再開・Web継続・取得回数維持・最終配信からのCron回収・スレッド/祖先での停止を対象とする。

## 実データの結果（内容は記録しない）

- 201件: リンク200件、除外テキスト1件、正規化後の重複0件。X175件、Web25件。
- タグ54件、所属366件。リスト1件、所属5件。元保存日2026-08-22〜2026-10-24。
- 本文あり197件（Web25件、Xの仮本文172件）。取得待ち175件。
- 修正後のSQLは `migration/data/stage7-review-sql/` に再生成した。16ファイル・629文、確認SQL11ファイル。`--local` のみで取り込みと確認を2回行い、200件・重複0件・未解放0件・所属不変・不一致0件。
- 隔離コピーのキュー選択は25件×8回、9回目0件。本文取得済み25件は上限0でも初回予約25件、2回目0件、429停止中0件。外部呼び出し0回。
- `npm run db:migrate:local`、SQL再生成・ローカルexecute・再execute・各回の確認、`npm run typecheck`、`npm test`（19ファイル・363テスト成功、うち移行テスト19件）、`npm run build`、`npm run check`（deployのdry-runのみ）を実行して成功。最大SQL文60,555バイト、最大ファイル208,463バイト。

## 本番前に必要なこと

手順の正本は [`migration/README.md`](../migration/README.md)。司令塔がユーザーに確認してから、外側のAI事業者/Gateway上限、バックアップ、migration、本番execute、確認、少量ずつのキュー起動を行う。今回は本番操作・有料API呼び出し・commit・pushをしていない。

FTS5を含むDBは全体の `wrangler d1 export` が失敗することをローカルで確認した（[公式の制約](https://developers.cloudflare.com/d1/best-practices/import-export-data/#export-an-existing-d1-database)）。`backup-d1.ps1` は通常15テーブルを `--table --no-schema` で退避し、migrationを添える。ローカルで全テーブルのexport成功を確認した。FTSは復元先のmigrationとトリガーで作り直す。本番のFTS削除は不要。テーブル間の一括スナップショットではないため、書き込みとキュー/Cronが動かない時間を確保する。バックアップ自体も個人情報・認証情報を含むのでgit管理外で保護する。
