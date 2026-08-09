$ErrorActionPreference = 'Stop'

$appRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path $appRoot 'install.json'
$config = Get-Content -Raw $configPath | ConvertFrom-Json

$env:PORT = [string]$config.port
$env:DESKTOP_PORT = [string]$config.desktopPort
$env:TOKEN = [string]$config.token

Set-Location $appRoot
& (Join-Path $appRoot 'runtime\node.exe') (Join-Path $appRoot 'server\index.js') *> (Join-Path $appRoot 'codex-proxy.log')
exit $LASTEXITCODE
