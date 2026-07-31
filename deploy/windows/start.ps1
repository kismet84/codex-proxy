$ErrorActionPreference = 'Stop'

$appRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path $appRoot 'install.json'
$config = Get-Content -Raw $configPath | ConvertFrom-Json

$env:PORT = [string]$config.port
$env:TOKEN = [string]$config.token
$env:CODEX_EXTENSION_VERSION = [string]$config.extensionVersion
$env:CODEX_SIDEPANEL_DIR = Join-Path $appRoot 'vendor\codex-sidepanel'

Set-Location $appRoot
& (Join-Path $appRoot 'runtime\node.exe') (Join-Path $appRoot 'server\index.js') *> (Join-Path $appRoot 'codex-proxy.log')
exit $LASTEXITCODE
