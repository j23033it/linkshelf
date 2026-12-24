# データのバックアップと整理

Node 24 とリポジトリの依存関係を使います。スクリプトはコミット対象、SQL・バックアップ・ログはすべて git 管理外の `migration/data/` に置きます。実データのURL・タイトル・本文・タグ名を報告やテストへ転記しないでください。

## バックアップと復元

プロジェクトルートの PowerShell で実行します。出力先は `migration/data/` 配下の**新しいディレクトリ**を指定します。`-Remote` を付けると本番が対象になるため、ユーザーの了承を得てから実行します。

```powershell
./migration/backup-d1.ps1 -Destination migration/data/local-backup
./migration/backup-d1.ps1 -Destination migration/data/production-backup -Remote
```

FTS5を含むDBの全体exportは[公式に非対応](https://developers.cloudflare.com/d1/best-practices/import-export-data/#export-an-existing-d1-database)です。**FTSを本番から削除せず**、通常テーブルを `--table` 指定・データのみで退避します。スキーマは同じディレクトリの `migrations/` にコピーします。バックアップには個人情報・認証情報・APIキー暗号文が含まれます。公開・コミットせず、安全な場所にもコピーしてください。暗号化鍵などWorkers Secretsは別途安全に保管します。 対象は `backup-d1.ps1` に列挙した 15 テーブルで、それ以外のテーブル（`item_posts`、`tag_aliases`、`item_addenda` など）は含まれません。

復元する場合は承認を得て空DBに退避時のmigrationを適用し、初期settings行を削除してから、`items,tags,lists,item_tags,list_items,settings,ai_model_prices,ai_usage,api_tokens,passkeys,sessions,auth_failures,auth_options,webauthn_challenges,mcp_rate_limits` の順にデータを戻します。FTSはmigrationのトリガーで再生成されます。既存DBへの上書き復元はこのスクリプトの対象外です。

## 既存データの一括整理（デプロイ時に 1 回）

`tags.name_key` のない既存タグと既存の重複アイテムグループをデプロイ時に 1 度だけ一括整理するツールです（毎時 Cron でのタグキー補完は廃止され、新規タグは作成時に常に `name_key` が付与されます）。タグ・別名・件数および重複関係を読み込んで整理計画を立て、1 つの SQL ファイル（`wrangler d1 execute --file`）として実行します（D1 のインポートはエラー時に全体がロールバックされます）。

### コマンド

既定は集計件数のみを表示する dry-run です。実行するには `--apply` を追加します。`--remote` による本番への実行は、必ずユーザーの了承を得てから実施します。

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
