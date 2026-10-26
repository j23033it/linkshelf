param(
  [Parameter(Mandatory=$true)][string]$Zip,
  [Parameter(Mandatory=$true)][string]$Destination
)
$ErrorActionPreference = 'Stop'
$dataRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'data'))
$target = [IO.Path]::GetFullPath($Destination)
$parent = (Resolve-Path -LiteralPath ([IO.Path]::GetDirectoryName($target))).Path
if (-not ($parent.Equals($dataRoot, [StringComparison]::OrdinalIgnoreCase) -or $parent.StartsWith($dataRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))) {
  throw 'Destination must be inside migration/data.'
}
if (Test-Path -LiteralPath $target) { throw 'Destination must be a new directory.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Zip).Path)
try {
  # Read only the four named JSON entries. No arbitrary paths/assets/executables.
  $entries = @('bookmarks.json', 'tags.json', 'lists.json', 'list_bookmarks.json') | ForEach-Object {
    $name = 'karakeep-export/data/' + $_
    $matches = @($archive.Entries | Where-Object { $_.FullName -ceq $name })
    if ($matches.Count -ne 1 -or $matches[0].Length -gt 64MB) { throw 'Missing, duplicate, or oversized JSON entry.' }
    $matches[0]
  }
  New-Item -ItemType Directory -Path $target | Out-Null
  foreach ($entry in $entries) {
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $target ([IO.Path]::GetFileName($entry.FullName))), $false)
  }
  Write-Output 'Extracted 4 JSON files.'
} finally { $archive.Dispose() }
