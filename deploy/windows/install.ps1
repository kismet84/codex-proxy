param(
    [int]$Port = 5690,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'CodexProxy'),
    [string]$TunnelToken = '',
    [switch]$SkipStartup,
    [switch]$SkipFirewall,
    [switch]$SkipTunnel,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$taskName = 'Codex Proxy'
$firewallName = 'Codex Proxy LAN'
$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$appSource = Join-Path $packageRoot 'app'

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Stop-CodexProxy {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    }

    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

$needsAdmin = $Uninstall -or -not ($SkipStartup -and $SkipFirewall -and $SkipTunnel)
if ($needsAdmin -and -not (Test-Administrator)) {
    $elevatedArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    foreach ($entry in $PSBoundParameters.GetEnumerator()) {
        if ($entry.Value -is [switch]) {
            if ($entry.Value) { $elevatedArgs += "-$($entry.Key)" }
        } else {
            $elevatedArgs += "-$($entry.Key)"
            $elevatedArgs += "`"$($entry.Value)`""
        }
    }
    $process = Start-Process powershell.exe -Verb RunAs -ArgumentList $elevatedArgs -Wait -PassThru
    exit $process.ExitCode
}

if ($Uninstall) {
    Stop-CodexProxy
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName $firewallName -ErrorAction SilentlyContinue

    $marker = Join-Path $InstallDir 'install.json'
    if (Test-Path $marker) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
        Write-Host 'Codex Proxy uninstalled. Cloudflared was kept because it may serve other tunnels.'
    } else {
        Write-Host "Install marker not found; directory was not removed: $InstallDir"
    }
    exit 0
}

if (-not [Environment]::Is64BitOperatingSystem) {
    throw 'This package supports Windows x64 only.'
}

$nativeManifest = Join-Path $env:LOCALAPPDATA 'OpenAI\extension\com.openai.codexextension.json'
if (-not (Test-Path $nativeManifest)) {
    throw 'Codex Native Host was not found. Install and open Codex Desktop once, then retry.'
}

foreach ($required in @(
    (Join-Path $appSource 'runtime\node.exe'),
    (Join-Path $appSource 'server\index.js'),
    (Join-Path $appSource 'vendor\codex-sidepanel\index.html')
)) {
    if (-not (Test-Path $required)) { throw "Package file is missing: $required" }
}

Stop-CodexProxy
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -Path (Join-Path $appSource '*') -Destination $InstallDir -Recurse -Force

$configPath = Join-Path $InstallDir 'install.json'
$appToken = $null
if (Test-Path $configPath) {
    $appToken = (Get-Content -Raw $configPath | ConvertFrom-Json).token
}
if (-not $appToken) {
    $randomBytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($randomBytes)
    $appToken = -join ($randomBytes | ForEach-Object { $_.ToString('x2') })
}
@{
    port = $Port
    token = $appToken
    extensionVersion = '1.2.27236.6274'
} | ConvertTo-Json | Set-Content -Path $configPath -Encoding UTF8

if (-not $SkipFirewall) {
    Remove-NetFirewallRule -DisplayName $firewallName -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $firewallName -Direction Inbound -Action Allow `
        -Protocol TCP -LocalPort $Port -Profile Private | Out-Null
}

if (-not $SkipStartup) {
    $powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $startScript = Join-Path $InstallDir 'start.ps1'
    $action = New-ScheduledTaskAction -Execute $powerShell `
        -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`"" `
        -WorkingDirectory $InstallDir
    $userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
    $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName

    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
        Start-Sleep -Seconds 1
        try {
            $ready = (Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200
            if ($ready) { break }
        } catch {}
    }
    if (-not $ready) {
        throw "Codex Proxy did not start. Log: $(Join-Path $InstallDir 'codex-proxy.log')"
    }
}

if (-not $SkipTunnel) {
    $tokenFile = Join-Path $packageRoot 'tunnel-token.txt'
    if (-not $TunnelToken -and (Test-Path $tokenFile)) {
        $TunnelToken = (Get-Content -Raw $tokenFile).Trim()
    }
    if ($TunnelToken) {
        $existingTunnel = Get-Service Cloudflared -ErrorAction SilentlyContinue
        if ($existingTunnel) {
            Write-Warning 'Cloudflared already exists; its configuration was left unchanged.'
        } else {
            $cloudflaredDir = Join-Path $env:ProgramFiles 'Cloudflared'
            $cloudflared = Join-Path $cloudflaredDir 'cloudflared.exe'
            New-Item -ItemType Directory -Path $cloudflaredDir -Force | Out-Null
            Copy-Item (Join-Path $appSource 'tools\cloudflared.exe') $cloudflared -Force
            & $cloudflared service install $TunnelToken
            if ($LASTEXITCODE -ne 0) { throw "Cloudflared service installation failed: $LASTEXITCODE" }
            Start-Service Cloudflared
        }
    } else {
        Write-Host 'No tunnel-token.txt: local/LAN deployment completed; public tunnel skipped.'
    }
}

$lanIp = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -First 1 -ExpandProperty IPAddress
Write-Host ''
Write-Host 'Codex Proxy installed successfully.'
Write-Host "Local: http://127.0.0.1:$Port/"
if ($lanIp) { Write-Host "LAN: http://$($lanIp):$Port/" }
