# データのバックアップと復元

Node 24 とリポジトリの依存関係を使います。バックアップは git 管理外の `migration/data/` に置きます。実データのURL・タイトル・本文・タグ名を報告やテストへ転記しないでください。

プロジェクトルートの PowerShell で実行します。出力先は `migration/data/` 配下の**新しいディレクトリ**を指定します。`-Remote` を付けると本番が対象になるため、ユーザーの了承を得てから実行します。

```powershell
./migration/backup-d1.ps1 -Destination migration/data/local-backup
./migration/backup-d1.ps1 -Destination migration/data/production-backup -Remote
```

FTS5を含むDBの全体exportは[公式に非対応](https://developers.cloudflare.com/d1/best-practices/import-export-data/#export-an-existing-d1-database)です。**FTSを本番から削除せず**、通常テーブルを `--table` 指定・データのみで退避します。スキーマは同じディレクトリの `migrations/` にコピーします。バックアップには個人情報・認証情報・APIキー暗号文が含まれます。公開・コミットせず、安全な場所にもコピーしてください。暗号化鍵などWorkers Secretsは別途安全に保管します。 対象は `backup-d1.ps1` に列挙した 15 テーブルで、それ以外のテーブル（`item_posts`、`tag_aliases`、`item_addenda` など）は含まれません。

復元する場合は承認を得て空DBに退避時のmigrationを適用し、初期settings行を削除してから、`items,tags,lists,item_tags,list_items,settings,ai_model_prices,ai_usage,api_tokens,passkeys,sessions,auth_failures,auth_options,webauthn_challenges,mcp_rate_limits` の順にデータを戻します。FTSはmigrationのトリガーで再生成されます。既存DBへの上書き復元はこのスクリプトの対象外です。
