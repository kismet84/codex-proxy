param(
    [string]$NodeExe = (Get-Command node).Source,
    [string]$CloudflaredExe = ''
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw (Join-Path $projectRoot 'package.json') | ConvertFrom-Json).version
$releaseRoot = Join-Path $projectRoot 'release'
$packageName = "CodexProxy-$version-windows-x64"
$staging = Join-Path $releaseRoot $packageName
$zipPath = Join-Path $releaseRoot "$packageName.zip"

if (-not $CloudflaredExe) {
    $cloudflaredCommand = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cloudflaredCommand) { $CloudflaredExe = $cloudflaredCommand.Source }
}
if (-not $CloudflaredExe) {
    throw 'cloudflared was not found. Pass -CloudflaredExe with the Windows x64 binary path.'
}

$resolvedRelease = [IO.Path]::GetFullPath($releaseRoot)
$resolvedProject = [IO.Path]::GetFullPath($projectRoot)
if (-not $resolvedRelease.StartsWith($resolvedProject, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to clean a directory outside the project: $resolvedRelease"
}

foreach ($required in @(
    $NodeExe,
    $CloudflaredExe,
    (Join-Path $projectRoot 'public\index.html'),
    (Join-Path $projectRoot 'node_modules\express\package.json')
)) {
    if (-not (Test-Path $required)) { throw "Build input is missing: $required" }
}

New-Item -ItemType Directory -Path $releaseRoot -Force | Out-Null
if (Test-Path $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

$app = Join-Path $staging 'app'
New-Item -ItemType Directory -Path $app -Force | Out-Null
Copy-Item (Join-Path $projectRoot 'package.json') $app
Copy-Item (Join-Path $projectRoot 'package-lock.json') $app
Copy-Item (Join-Path $projectRoot 'server') $app -Recurse
Copy-Item (Join-Path $projectRoot 'public') $app -Recurse
Copy-Item (Join-Path $projectRoot 'node_modules') $app -Recurse

New-Item -ItemType Directory -Path (Join-Path $app 'runtime') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $app 'tools') -Force | Out-Null
Copy-Item $NodeExe (Join-Path $app 'runtime\node.exe')
Copy-Item $CloudflaredExe (Join-Path $app 'tools\cloudflared.exe')
Copy-Item (Join-Path $projectRoot 'deploy\windows\start.ps1') $app
Copy-Item (Join-Path $projectRoot 'deploy\windows\start.vbs') $app
Copy-Item (Join-Path $projectRoot 'deploy\windows\install.ps1') $staging
Copy-Item (Join-Path $projectRoot 'deploy\windows\INSTALL.cmd') $staging
Copy-Item (Join-Path $projectRoot 'deploy\windows\UNINSTALL.cmd') $staging
Copy-Item (Join-Path $projectRoot 'deploy\windows\README.txt') $staging

$hashFiles = @(
    'app\runtime\node.exe',
    'app\tools\cloudflared.exe',
    'app\start.vbs',
    'app\start.ps1',
    'app\server\index.js',
    'app\public\app.js',
    'app\public\api.js'
)
$hashFiles | ForEach-Object {
    $hash = Get-FileHash (Join-Path $staging $_) -Algorithm SHA256
    "$($hash.Hash)  $_"
} | Set-Content (Join-Path $staging 'SHA256SUMS.txt') -Encoding ASCII

Compress-Archive -Path $staging -DestinationPath $zipPath -CompressionLevel Optimal
Get-Item $zipPath | Select-Object FullName, Length, LastWriteTime
