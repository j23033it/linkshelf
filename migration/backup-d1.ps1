param(
  [Parameter(Mandatory=$true)][string]$Destination,
  [switch]$Remote
)
$ErrorActionPreference = 'Stop'
$dataRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'data'))
$target = [IO.Path]::GetFullPath($Destination)
$parent = (Resolve-Path -LiteralPath ([IO.Path]::GetDirectoryName($target))).Path
if (-not ($parent.Equals($dataRoot, [StringComparison]::OrdinalIgnoreCase) -or $parent.StartsWith($dataRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))) {
  throw 'Destination must be inside migration/data.'
}
if (Test-Path -LiteralPath $target) { throw 'Destination must be new.' }
$location = if ($Remote) { '--remote' } else { '--local' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$wrangler = Join-Path $projectRoot 'node_modules/wrangler/bin/wrangler.js'
$config = Join-Path $projectRoot 'wrangler.jsonc'
New-Item -ItemType Directory -Path $target | Out-Null
# FTS and its shadow tables are derived. Export only ordinary application tables,
# data only; restore into the schema produced by migrations (including FTS).
$tables = @('items', 'tags', 'lists', 'item_tags', 'list_items', 'settings', 'ai_model_prices', 'ai_usage',
  'api_tokens', 'passkeys', 'sessions', 'auth_failures', 'auth_options', 'webauthn_challenges', 'mcp_rate_limits')
foreach ($table in $tables) {
  $file = Join-Path $target ($table + '.sql')
  & node $wrangler d1 export DB $location --config $config --table $table --no-schema --output $file
  if ($LASTEXITCODE -ne 0) { throw 'Backup failed. Stop before import; keep the partial backup private.' }
}
Copy-Item -LiteralPath (Join-Path $projectRoot 'migrations') -Destination (Join-Path $target 'migrations') -Recurse
Write-Output 'Backed up 15 ordinary application tables and the schema migrations. Keep this directory private.'
