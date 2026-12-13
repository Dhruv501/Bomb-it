[CmdletBinding(DefaultParameterSetName='Pilot')]
param(
    [Parameter(Mandatory, ParameterSetName='Pilot')]
    [string[]]$ApprovedOrigins,
    [Parameter(Mandatory, ParameterSetName='DryRun')]
    [switch]$DryRunOnly,
    [ValidateSet('fuse-circuit-multiplayer','fuse-circuit')]
    [string]$WorkerName = 'fuse-circuit-multiplayer'
)

$ErrorActionPreference = 'Stop'
$origins = @()
foreach ($origin in $ApprovedOrigins) {
    if ($origin -cnotmatch '^https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]+)?$') {
        throw 'Use an exact HTTPS browser origin without a wildcard, path, query or credentials.'
    }
    $uri = [uri]$origin
    if ($uri.IsLoopback -or $uri.Host -notmatch '\.' -or $uri.Authority -cne $origin.Substring(8)) {
        throw 'Use the exact public HTTPS origin serialized by the browser, including a port only if non-default.'
    }
    $origins += $origin
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$source = Get-Content -LiteralPath (Join-Path $projectRoot 'wrangler.toml') -Raw
$nameLine = '(?m)^name = "fuse-circuit-multiplayer"'
if ([regex]::Matches($source, $nameLine).Count -ne 1) {
    throw 'Review the canonical Worker name before preparing production.'
}
$source = $source -replace $nameLine, ('name = "' + $WorkerName + '"')
$originLine = '(?m)^APPROVED_ORIGINS = "[^"]*"'
$routeLine = '(?m)^workers_dev = true\r?$'
if ([regex]::Matches($source, $originLine).Count -ne 1 -or
    [regex]::Matches($source, $routeLine).Count -ne 1 -or
    $source -match '(?m)^preview_urls\s*=') {
    throw 'Review the Wrangler source config before regenerating the production config.'
}
$originValue = ($origins | Select-Object -Unique) -join ','
$generated = $source -replace $originLine, ('APPROVED_ORIGINS = "' + $originValue + '"')
$generated = $generated -replace $routeLine, "workers_dev = true`npreview_urls = false"
$fileName = if ($DryRunOnly) { 'wrangler.production.dry-run.toml' } else { 'wrangler.production.local.toml' }
$destination = Join-Path $projectRoot $fileName
Set-Content -LiteralPath $destination -Value $generated -Encoding utf8NoBOM -NoNewline
Write-Output $destination
