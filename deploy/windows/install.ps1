param(
    [int]$Port = 5690,
    [int]$DesktopPort = 0,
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
$defaultInstallDir = Join-Path $env:LOCALAPPDATA 'CodexProxy'
$desktopEnvName = 'CODEX_APP_SERVER_WS_URL'
$DesktopPort = if ($DesktopPort) { $DesktopPort } else { $Port + 1 }
if ($DesktopPort -lt 1 -or $DesktopPort -gt 65535 -or $DesktopPort -eq $Port) {
    throw 'DesktopPort must be a valid port different from Port.'
}
$desktopWsUrl = "ws://127.0.0.1:$DesktopPort/api"
$managesRegisteredTask = -not $SkipStartup -or
    [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') -eq [IO.Path]::GetFullPath($defaultInstallDir).TrimEnd('\')

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Set-UserEnvironmentVariable {
    param([string]$Name, $Value)

    if (-not ('CodexProxy.NativeMethods' -as [type])) {
        Add-Type -TypeDefinition @'
namespace CodexProxy {
    using System;
    using System.Runtime.InteropServices;
    public static class NativeMethods {
        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern IntPtr SendMessageTimeout(
            IntPtr hWnd, uint message, UIntPtr wParam, string lParam,
            uint flags, uint timeout, out UIntPtr result);
    }
}
'@
    }
    $previousValue = [Environment]::GetEnvironmentVariable($Name, 'User')
    $broadcastResult = [UIntPtr]::Zero
    try {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'User')
        $broadcastStatus = [CodexProxy.NativeMethods]::SendMessageTimeout(
            [IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 0x2, 5000,
            [ref]$broadcastResult
        )
        if ($broadcastStatus -eq [IntPtr]::Zero) {
            throw 'Windows did not accept the environment change broadcast.'
        }
    } catch {
        [Environment]::SetEnvironmentVariable($Name, $previousValue, 'User')
        throw
    }
}

function Stop-CodexProxy {
    if ($managesRegisteredTask) {
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        }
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
        $installedConfig = Get-Content -Raw $marker | ConvertFrom-Json
        $currentDesktopUrl = [Environment]::GetEnvironmentVariable($desktopEnvName, 'User')
        if ($installedConfig.PSObject.Properties.Name -contains 'previousCodexAppServerWsUrl' -and
            $currentDesktopUrl -eq "ws://127.0.0.1:$($installedConfig.desktopPort)/api") {
            Set-UserEnvironmentVariable `
                $desktopEnvName $installedConfig.previousCodexAppServerWsUrl
        }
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
    (Join-Path $appSource 'start.vbs'),
    (Join-Path $appSource 'server\index.js'),
    (Join-Path $appSource 'public\index.html')
)) {
    if (-not (Test-Path $required)) { throw "Package file is missing: $required" }
}

Stop-CodexProxy
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -Path (Join-Path $appSource '*') -Destination $InstallDir -Recurse -Force

$configPath = Join-Path $InstallDir 'install.json'
$appToken = $null
$previousDesktopUrl = $null
$desktopUrlCaptured = $false
$currentDesktopUrl = [Environment]::GetEnvironmentVariable($desktopEnvName, 'User')
if (Test-Path $configPath) {
    $existingConfig = Get-Content -Raw $configPath | ConvertFrom-Json
    if ($existingConfig.authVersion -eq 1) {
        $appToken = $existingConfig.token
    }
    $existingDesktopUrl = if ($existingConfig.desktopPort) {
        "ws://127.0.0.1:$($existingConfig.desktopPort)/api"
    } else { $null }
    if ($existingConfig.PSObject.Properties.Name -contains 'previousCodexAppServerWsUrl' -and
        ($SkipStartup -or $currentDesktopUrl -eq $existingDesktopUrl)) {
        $previousDesktopUrl = $existingConfig.previousCodexAppServerWsUrl
        $desktopUrlCaptured = $true
    }
}
if (-not $appToken) {
    $randomBytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($randomBytes)
    $appToken = -join ($randomBytes | ForEach-Object { $_.ToString('x2') })
}
$newConfig = @{
    port = $Port
    desktopPort = $DesktopPort
    token = $appToken
    authVersion = 1
}
if ($desktopUrlCaptured) {
    $newConfig.previousCodexAppServerWsUrl = $previousDesktopUrl
}
if (-not $SkipStartup) {
    if (-not $desktopUrlCaptured) {
        $previousDesktopUrl = $currentDesktopUrl
    }
    $newConfig.previousCodexAppServerWsUrl = $previousDesktopUrl
}
$newConfig | ConvertTo-Json | Set-Content -Path $configPath -Encoding UTF8

if (-not $SkipFirewall) {
    Remove-NetFirewallRule -DisplayName $firewallName -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $firewallName -Direction Inbound -Action Allow `
        -Protocol TCP -LocalPort $Port -Profile Private | Out-Null
}

if (-not $SkipStartup) {
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $startScript = Join-Path $InstallDir 'start.vbs'
    $action = New-ScheduledTaskAction -Execute $wscript `
        -Argument "`"$startScript`"" `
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

if (-not $SkipStartup) {
    Set-UserEnvironmentVariable $desktopEnvName $desktopWsUrl
}

$lanIp = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -First 1 -ExpandProperty IPAddress
Write-Host ''
Write-Host 'Codex Proxy installed successfully.'
Write-Host "Local: http://127.0.0.1:$Port/"
if ($lanIp) { Write-Host "LAN: http://$($lanIp):$Port/" }
if (-not $SkipStartup) {
    Write-Host "Desktop relay: $desktopWsUrl"
    Write-Host 'Fully exit and reopen Codex Desktop to use the shared App Server.'
}
Write-Host "Access key: $appToken"
