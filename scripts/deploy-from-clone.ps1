param(
    [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop

$projectRoot = Split-Path -Parent $PSScriptRoot
$cacheRoot = Join-Path $projectRoot '.cache'
New-Item -ItemType Directory -Path $cacheRoot -Force | Out-Null

function Get-PortableNode {
    $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
    $release = $index |
        Where-Object { $_.lts -and $_.files -contains 'win-x64-zip' } |
        Select-Object -First 1
    if (-not $release) { throw 'No Windows x64 Node.js LTS release was found.' }

    $archiveName = "node-$($release.version)-win-x64.zip"
    $archivePath = Join-Path $cacheRoot $archiveName
    $nodeRoot = Join-Path $cacheRoot "node-$($release.version)-win-x64"
    $baseUrl = "https://nodejs.org/dist/$($release.version)"

    if (-not (Test-Path $archivePath)) {
        Invoke-WebRequest "$baseUrl/$archiveName" -OutFile $archivePath -UseBasicParsing
    }
    $checksums = (Invoke-WebRequest "$baseUrl/SHASUMS256.txt" -UseBasicParsing).Content
    $checksumLine = ($checksums -split "`n") |
        Where-Object { $_.Trim().EndsWith("  $archiveName") } |
        Select-Object -First 1
    if (-not $checksumLine) { throw "Node.js checksum was not found for $archiveName." }
    $expected = ($checksumLine.Trim() -split '\s+')[0]
    $actual = (Get-FileHash $archivePath -Algorithm SHA256).Hash
    if ($actual -ne $expected) { throw 'Node.js SHA256 verification failed.' }

    if (-not (Test-Path (Join-Path $nodeRoot 'node.exe'))) {
        Expand-Archive -LiteralPath $archivePath -DestinationPath $cacheRoot -Force
    }
    return $nodeRoot
}

function Get-Cloudflared {
    $target = Join-Path $cacheRoot 'cloudflared-windows-amd64.exe'
    $headers = @{ 'User-Agent' = 'codex-proxy-deployer' }
    $release = Invoke-RestMethod `
        'https://api.github.com/repos/cloudflare/cloudflared/releases/latest' `
        -Headers $headers
    $asset = $release.assets |
        Where-Object name -EQ 'cloudflared-windows-amd64.exe' |
        Select-Object -First 1
    if (-not $asset) { throw 'Cloudflared Windows x64 asset was not found.' }

    $match = [regex]::Match(
        $release.body,
        'cloudflared-windows-amd64\.exe:\s*([a-fA-F0-9]{64})'
    )
    if (-not $match.Success) { throw 'Cloudflared SHA256 was not found in the release notes.' }

    if (-not (Test-Path $target)) {
        Invoke-WebRequest $asset.browser_download_url -OutFile $target -UseBasicParsing
    }
    $actual = (Get-FileHash $target -Algorithm SHA256).Hash
    if ($actual -ne $match.Groups[1].Value) {
        Remove-Item -LiteralPath $target -Force
        throw 'Cloudflared SHA256 verification failed.'
    }
    return $target
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
$nodeMajor = if ($nodeCommand) {
    [int]((& $nodeCommand.Source --version).TrimStart('v').Split('.')[0])
} else {
    0
}

if ($nodeMajor -ge 22 -and $npmCommand) {
    $nodeExe = $nodeCommand.Source
    $npmCmd = $npmCommand.Source
} else {
    $nodeRoot = Get-PortableNode
    $nodeExe = Join-Path $nodeRoot 'node.exe'
    $npmCmd = Join-Path $nodeRoot 'npm.cmd'
}

$cloudflaredExe = Get-Cloudflared

Push-Location $projectRoot
try {
    & $npmCmd ci --omit=dev
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed: $LASTEXITCODE" }

    & (Join-Path $PSScriptRoot 'build-windows-release.ps1') `
        -NodeExe $nodeExe -CloudflaredExe $cloudflaredExe
} finally {
    Pop-Location
}

if ($BuildOnly) { exit 0 }

$version = (Get-Content -Raw (Join-Path $projectRoot 'package.json') | ConvertFrom-Json).version
$packageRoot = Join-Path $projectRoot "release\CodexProxy-$version-windows-x64"
$tokenFile = Join-Path $projectRoot 'tunnel-token.txt'
if (Test-Path $tokenFile) {
    Copy-Item $tokenFile (Join-Path $packageRoot 'tunnel-token.txt') -Force
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $packageRoot 'install.ps1')
if ($LASTEXITCODE -ne 0) { throw "Installer failed: $LASTEXITCODE" }
