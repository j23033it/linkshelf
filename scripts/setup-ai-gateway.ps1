# Creates (or updates) the "linkshelf" AI Gateway via the Cloudflare API.
# Run it yourself; the token is read with a hidden prompt and is never printed or saved.
# Token needs: Account > AI Gateway > Edit. Delete the token after this script succeeds.
$ErrorActionPreference = 'Stop'
$account = '2d9581022693bf27f73a260b1004a5f9'
$gateway = 'linkshelf'
$base = "https://api.cloudflare.com/client/v4/accounts/$account/ai-gateway/gateways"

$secure = Read-Host 'Cloudflare API token (AI Gateway Edit)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
$headers = @{ Authorization = "Bearer $token" }

# window is 86400; if the API unit is not seconds the window only gets longer, which is stricter.
$body = @{
  id = $gateway
  authentication = $true
  byok_only = $true
  collect_logs = $true
  cache_invalidate_on_update = $true
  cache_ttl = 0
  rate_limiting_interval = 0
  rate_limiting_limit = 0
  spend_limits = @{
    enabled = $true
    rules = @(@{ id = 'daily-2usd'; enabled = $true; limit = 2; limitType = 'cost'; window = 86400; technique = 'sliding' })
  }
}

try {
  $existing = Invoke-RestMethod -Method Get -Uri "$base/$gateway" -Headers $headers
  $found = $existing.success
} catch { $found = $false }

$json = $body | ConvertTo-Json -Depth 6
if ($found) {
  $body.Remove('id')
  $json = $body | ConvertTo-Json -Depth 6
  $result = Invoke-RestMethod -Method Put -Uri "$base/$gateway" -Headers $headers -ContentType 'application/json' -Body $json
} else {
  $result = Invoke-RestMethod -Method Post -Uri $base -Headers $headers -ContentType 'application/json' -Body $json
}
$token = $null

$g = $result.result
[pscustomobject]@{
  success = $result.success
  id = $g.id
  authentication = $g.authentication
  byok_only = $g.byok_only
  cache_ttl = $g.cache_ttl
  spend_limits = ($g.spend_limits | ConvertTo-Json -Depth 6 -Compress)
} | Format-List
