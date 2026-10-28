# karakeep からの移行

Node 24 とリポジトリの依存関係を使う、一度限りの取り込みツールです。スクリプトはコミット対象、入力・SQL・バックアップ・ログはすべて git 管理外の `migration/data/` に置きます。実データのURL・タイトル・本文・タグ名を報告やテストへ転記しないでください。

## ローカルで試す

プロジェクトルートの PowerShell で実行します。展開先と生成先は**新しいディレクトリ**を指定します。ZIP から取り出すのは、固定パスの JSON 4 ファイルだけです。assets や実行ファイルは展開しません。展開済みの `data/`、その親、エクスポートのルートも入力にできます。

```powershell
npm ci
npm run db:migrate:local
./migration/extract-karakeep.ps1 -Zip migration/data/karakeep-data-2026-10-26.zip -Destination migration/data/import-input
node migration/import-karakeep.ts migration/data/import-input --dry-run
node migration/import-karakeep.ts migration/data/import-input --out migration/data/import-sql
```

dry-run は集計だけを表示し、DB・SQLファイルを変更しません。SQL生成もDBやネットワークには接続しません。HTMLは parse5 でテキスト化し、最大30,000文字にします。アプリの `src/shared/url.ts` を直接使って正規化します。正規化後の重複は最古の保存日時を残し、タグとリスト所属を統合します。

SQLは1文95,000バイト以下、1ファイル40文・250,000バイト以下に分割します。1文が大きすぎる場合は生成を中止します。D1の1文100,000バイト制限に余裕を持たせるためです（[公式の制限](https://developers.cloudflare.com/d1/platform/limits/)）。エラーに個人データを含めないため、入力不正時は理由コードだけを表示します。

既存のローカルデータを退避したい場合は先に次を実行します。ローカルの開発サーバーは止め、取り込み後も起動しないでください。通常のキューconsumerが動くと本文をネットワークから取得します。

```powershell
./migration/backup-d1.ps1 -Destination migration/data/local-before-import
```

番号順に実行し、途中で失敗したら止めます。Wranglerの失敗時ログにはSQLが含まれる可能性があるため、共有しないでください。

```powershell
Get-ChildItem migration/data/import-sql/import-*.sql | Sort-Object Name | ForEach-Object {
  npx wrangler d1 execute DB --local --config wrangler.jsonc --file $_.FullName
  if ($LASTEXITCODE -ne 0) { throw 'Import failed; stop here.' }
}
node migration/verify-karakeep.ts migration/data/import-sql
if ($LASTEXITCODE -ne 0) { throw 'Verification failed.' }
```

上の実行ループと確認をもう一度実行し、件数が変わらず `mismatches=0` になることを確認します。`INSERT OR IGNORE` と canonical URL の UNIQUE により、既存の本文・日時・処理状態を上書きしません。既存URLにも移行元のタグとリスト所属を補います。入力内の同名リストはSQL生成時に拒否します。取り込み先に同名リストが2件以上あれば、生成SQLの先頭の検査で書き込み前に停止します。1件だけならそのIDを再利用し、設定と所属を同じ一意のIDで照合します。確認時に同名リストが増えていた場合や保存日時が違う場合も不一致になるので、司令塔が内容をローカルで調べて判断します。

新規アイテムは一時的に `error=karakeep_import_staged, ai_retryable=0, fetch_retryable=0` で入り、全所属を挿入した後の最終UPDATEで処理対象になります。取り込み途中のCronはこれらを選びません。途中失敗時は修正後に全ファイルを番号順に再実行できます。確認結果の `staged_items` は0である必要があります。

検証スクリプトは、入力に対応する200件の存在・保存日時・種別、全タグ、タグ所属、リスト設定と所属、URL重複を確認し、集計だけを表示します。保存日時を全件照合することでホームの `created_at DESC,id DESC` の並びを維持しているか確認できます。既存アイテムがあるDBでは全体件数は入力より多くても構いません。

外部取得・AIを呼ばず、生成SQLを隔離した一時D1へ流してキュー選択とAIの費用予約だけを試すには、次を使います。実際のローカルD1は変更せず、APIキーも不要です。

```powershell
node migration/check-admission.mjs migration/data/import-sql
```

この確認は25件ずつの模擬送信、初回だけの日次件数・費用制限免除、2回目の停止、429停止の維持を検査します。実際の本文取得・AI応答の確認ではありません。

## 本番への反映（司令塔がユーザーの了承後に実施）

以下の `--remote`・本番API・バックアップ・設定変更は今回実行していません。ユーザーに確認してから司令塔が実施します。

1. コードのレビューと全検査を終え、通常の手順で承認済みの本番反映を行います。Cloudflare無料プランのままとし、D1・Queuesの残量と本番DBのbindingを確認します。各AI事業者の利用上限、Authenticated AI Gatewayの日次Spend limit、本文ログ無効化・自動再試行無効化を先に設定します。GoogleのGateway経路など段階3からの未検証事項も先に解消します。初回移行はアプリの件数・費用停止を免除するため、外側の上限を省略できません。
2. 書き込み操作を止め、キューの実行が落ち着き、毎時Cronが重ならない時間にバックアップを取ります。連続するテーブルexportは一括スナップショットではありません。キュー・Cronが実行中なら整合した退避とは扱わず、静止時間を確保し直します。必要ならD1 Time Travelの復旧位置も控えます。
3. **取り込み前**に、次のバックアップを完了させます。既存DBに0005までのスキーマがあることが前提です。初回構築で空DBなら承認済みの全migration適用後にバックアップします。

```powershell
./migration/backup-d1.ps1 -Destination migration/data/production-before-import -Remote
# 中では各通常テーブルについて以下を実行（15テーブル）:
# npx wrangler d1 export DB --remote --config wrangler.jsonc --table items --no-schema --output migration/data/production-before-import/items.sql
```

FTS5を含むDBの全体exportは[公式に非対応](https://developers.cloudflare.com/d1/best-practices/import-export-data/#export-an-existing-d1-database)です。**FTSを本番から削除せず**、通常テーブルを `--table` 指定・データのみで退避します。スキーマは同じディレクトリの `migrations/` にコピーします。バックアップには個人情報・認証情報・APIキー暗号文が含まれます。公開・コミットせず、安全な場所にもコピーしてください。暗号化鍵などWorkers Secretsは別途安全に保管します。

復元する場合は承認を得て空DBに退避時のmigrationを適用し、初期settings行を削除してから、`items,tags,lists,item_tags,list_items,settings,ai_model_prices,ai_usage,api_tokens,passkeys,sessions,auth_failures,auth_options,webauthn_challenges,mcp_rate_limits` の順にデータを戻します。FTSはmigrationのトリガーで再生成されます。既存DBへの上書き復元はこのスクリプトの対象外です。

4. 0007を含むmigrationを適用します。0006は本番適用済みのまま変更せず、0007で共有のFxTwitter停止期限 `settings.fx_cooldown_until` を追加します。承認後のコマンドです。

```powershell
npx wrangler d1 migrations apply DB --remote --config wrangler.jsonc
```

5. ローカルで検証した同じ入力から作ったSQLを、番号順に実行して確認します。最終ファイルで処理対象になるため、**最終UPDATE以降はCronだけでも本文取得・AI処理が始まり得ます**。事業者/Gatewayの上限設定と実行承認をこの時点までに終えてください。キュー起動後は本文やAI状態が変わるため、確認SQLは件数・元日時・所属を照合し、初期状態への一致は要求しません。

```powershell
Get-ChildItem migration/data/import-sql/import-*.sql | Sort-Object Name | ForEach-Object {
  npx wrangler d1 execute DB --remote --config wrangler.jsonc --file $_.FullName
  if ($LASTEXITCODE -ne 0) { throw 'Import failed; stop here.' }
}
node migration/verify-karakeep.ts migration/data/import-sql --remote
if ($LASTEXITCODE -ne 0) { throw 'Verification failed.' }
```

6. 本番の `/settings` にログインしたブラウザの開発者コンソールで、**25件以下を一度ずつ**次のように送ります。自動ループにせず、少なくとも2分待ち、取得状況・停止理由を見て次を送ります（API自体の制限は60秒に1回）。25件のXは0〜120秒の遅延に分散するため、最後の取得が進んだことも確認します。

```javascript
await (await fetch('/api/settings/ai/migration/requeue', {
  method: 'POST', credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 25 }),
})).json()
```

セッションと完全一致Originが必須です。Bearerトークンでは呼べません。`limit` は1〜25の整数、全セッション共通で60秒に1回です。超過時は429と `Retry-After: 60`。APIはキュー送信のみで、AI・本文取得を直接呼びません。停止理由・試行回数・費用履歴を解除しません。`/resume` の連打は停止理由まで解除するため移行起動には使いません。

200件は最大8回の選択で送れますが、Cronや取得完了からのAI送信が先に進めた場合は少なくなります。`enqueued=0` は「現在選べるものがない」の意味で、完了の保証ではありません。未設定AIや429停止・再試行上限でも0になります。確認SQLと設定画面で理由を確認してください。`job_enqueued_at` により送信済み24時間以内のアイテムは重複送信しません。

Queuesは既存のbatch size 1・同時実行2を維持します。`requeuePending` は移行Xの取得メッセージだけに `delaySeconds=0,5,10,…` を付けます。手動APIだけでなくCron・再開からの再送にも適用します。同時に25件を取得し始めることを避ける5秒刻みで、Web取得・AIメッセージは遅らせません。[メッセージごとの遅延](https://developers.cloudflare.com/queues/configuration/javascript-apis/#messagesendrequest)を使い、送信呼び出しは1バッチのままです。1件から複数のFxTwitterリクエストが発生し、バッチ間でも重なるため、厳密な全体QPS制限ではありません。毎時Cronの選択上限は100件です。

FxTwitterの429または5xxを検出すると、D1の共有停止期限を少なくとも15分先へ延ばします。ステータス・スレッド・祖先の各FxTwitterリクエスト前に確認し、期限内は通常保存も移行分もX取得を遅延再試行します。その場でvxTwitter等へ切り替えたり、仮本文でAIへ進めたりしません。Web取得には影響しません。停止は個別アイテムの失敗ではないため取得回数を消費せず、期限が来れば再開します。送信済みのキューにも効き、Cronも停止中のXを選びません。検出時点ですでに送信済みのHTTPリクエストは取り消せません。Queuesの配信上限は維持し、最後の配信でも停止待ちなら送信マーカーを解放して、期限後にCronから回収します。その他の取得失敗は合計3回までです。実際の上流負荷は未検証なので、429・失敗増加時は手動の追加送信も止めて確認します。

7. 処理終了後に再び確認スクリプトを実行し、件数・重複・所属・保存日時を確認します。AIが追加したタグ・リスト所属は増えることがあります。移行元タグは `source='karakeep' AND processed_at IS NULL` の間、失敗後の自動再試行でも残してAIのタグを足します。初成功後の再要約は通常どおり置き換えます。`tags_manual=1` の手動分類は初成功の前後とも変更しません。設定画面で失敗・停止理由と費用履歴を確認し、通常の件数・費用上限を維持します。費用の初回免除は `source='karakeep' AND ai_runs=0` に限り、タグ保護とは独立しています。再試行・再要約は通常枠です。Gatewayの429停止と使用量不明による停止は初回も免除しません。

## 既存データの一括整理（デプロイ時に 1 回）

`tags.name_key` のない既存タグと既存の重複アイテムグループをデプロイ時に 1 度だけ一括整理するツールです（毎時 Cron でのタグキー補完は廃止され、新規タグは作成時に常に `name_key` が付与されます）。タグ・別名・件数および重複関係を読み込んで整理計画を立て、1 つの SQL ファイル（`wrangler d1 execute --file`）として実行します（D1 のインポートはエラー時に全体がロールバックされます）。

### コマンド

既定は集計件数のみを表示する dry-run です。実行するには `--apply` を追加します。`--remote` による本番への実行は、「本番への反映（司令塔がユーザーの了承後に実施）」と同様に必ずユーザーの了承を得てから実施します。

```powershell
# ローカル dry-run（件数確認）
node migration/cleanup-existing.ts --local

# ローカル適用
node migration/cleanup-existing.ts --local --apply

# 本番 dry-run（件数確認。ユーザー了承後に実施）
node migration/cleanup-existing.ts --remote

# 本番適用（ユーザー了承後に実施）
node migration/cleanup-existing.ts --remote --apply
```

### デプロイ手順

本番デプロイ時は以下の順序で実行します。

1. 本番 D1 のバックアップ
2. migration の適用（`0012_dedupe.sql`、`0013_tags.sql` など）
3. dry-run の実行（`--remote`）
4. 出力された件数（stats）の確認
5. `--apply` の実行（`--remote --apply`）

### 動作仕様と確認項目

- **事前検査と中断（snapshot_changed）**：SQL ファイルの先頭でスナップショット検査（preflight）を行います。計画作成後にタグ・別名・対象アイテムに変更があった場合は `snapshot_changed` でファイル全体が中断され、何も変更されません。その場合はスクリプトを再実行します。
- **タグの統合規則**：同一キーのタグは 1 つの残す側（小文字・ハイフンのみの slug 形式でない表記を優先、次いで使用件数順）に統合され、消える側のタグ名は `tag_aliases` に登録されます。
- **重複アイテムの統合とスキップ件数**：Cron と同一の統合ルールを適用します。50 件を超えるグループ（連結成分、`too_large`）や、本文取得中・AI 処理中のアイテムを含むグループ（`skipped`）は統合をスキップし、件数として報告します（AI 処理からは除外されたまま維持されます）。
- **一時ファイルと秘匿性**：生成された一時 SQL ファイルは git 管理外の `migration/data/` 配下に作成され、実行後に自動削除されます（エラー時も削除）。出力には件数のみが含まれ、タグ名や URL などの個人データは一切出力されません。

## Xの代替本文

取り込み時に `content.description` をテキスト化して `content_text` に仮保存し、`fetch_status=pending` にします。本文取得が成功したら取得結果で置換します。失敗しても説明文を消さず、再試行対象は最大3回まで取得します。最終失敗・恒久エラーで説明文があれば `fetch_status=done, fetch_error=karakeep_description_fallback, thread_partial=1` とし、その本文でAI処理へ進みます。最終試行中の中断もCron回収で同様に扱います。説明文のないXは失敗状態を残し、本文なしではAIを呼びません。

## 今回のローカル検証

2026-10-26の入力: 全201件、リンク200件、除外テキスト1件、重複0件。取り込みはX175件・Web25件、タグ54件・所属366件、リスト1件・所属5件。保存日時は2026-08-22〜2026-10-24。本文あり197件（Web25件・Xの仮本文172件）、取得待ち175件でした。

修正後のSQLを `migration/data/stage7-review-sql/` に再生成しました。16ファイル・629文、確認SQLは11ファイルです。`--local` のみで取り込みと確認を2回行い、200件・重複0件・未解放0件・所属数不変・不一致0件を確認しました。以前の隔離コピーでは25件×8回と最後0件、本文取得済み25件の初回費用予約のみ許可、2回目と429停止時は0件を確認済みです。修正後は型検査、363件のテスト、build、deploy dry-runが成功しています。本番の取り込み・キュー送信・外部取得・有料AI呼び出しは実行していません。
