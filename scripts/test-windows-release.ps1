param(
    [string]$ZipPath = ''
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$releaseRoot = Join-Path $projectRoot 'release'
if (-not $ZipPath) {
    $ZipPath = Get-ChildItem $releaseRoot -Filter 'CodexProxy-*-windows-x64.zip' |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1 -ExpandProperty FullName
}

$testRoot = Join-Path $releaseRoot '.validation'
$installDir = Join-Path $testRoot 'installed'
$winPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$runner = $null
$desktopEnvName = 'CODEX_APP_SERVER_WS_URL'
$originalDesktopEnv = [Environment]::GetEnvironmentVariable($desktopEnvName, 'User')

$resolvedTest = [IO.Path]::GetFullPath($testRoot)
$resolvedRelease = [IO.Path]::GetFullPath($releaseRoot)
if (-not $resolvedTest.StartsWith($resolvedRelease, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to clean a directory outside release: $resolvedTest"
}

if (Test-Path $testRoot) { Remove-Item -LiteralPath $testRoot -Recurse -Force }
New-Item -ItemType Directory -Path $testRoot | Out-Null

try {
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $testRoot
    $packageDir = Get-ChildItem $testRoot -Directory |
        Where-Object Name -Like 'CodexProxy-*' |
        Select-Object -First 1 -ExpandProperty FullName
    $installerSource = Get-Content -Raw (Join-Path $packageDir 'install.ps1')
    $tunnelIndex = $installerSource.IndexOf('if (-not $SkipTunnel)')
    $desktopEnvironmentIndex = $installerSource.LastIndexOf(
        'Set-UserEnvironmentVariable $desktopEnvName $desktopWsUrl'
    )
    if ($desktopEnvironmentIndex -lt $tunnelIndex -or
        $installerSource -notmatch '\$currentDesktopUrl -eq \$existingDesktopUrl' -or
        $installerSource -notmatch '\$broadcastStatus -eq \[IntPtr\]::Zero') {
        throw 'Desktop environment is applied before install success or does not preserve user overrides.'
    }

    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $desktopPort = $port + 1

    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    @{
        port = $port
        token = 'legacy-exposed-token'
    } | ConvertTo-Json | Set-Content (Join-Path $installDir 'install.json') -Encoding UTF8

    & $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $packageDir 'install.ps1') `
        -InstallDir $installDir -Port $port -SkipStartup -SkipFirewall -SkipTunnel
    if ($LASTEXITCODE -ne 0) { throw "Installer exit code: $LASTEXITCODE" }

    $firstConfig = Get-Content -Raw (Join-Path $installDir 'install.json') | ConvertFrom-Json
    if ($firstConfig.authVersion -ne 1 -or $firstConfig.token -eq 'legacy-exposed-token') {
        throw 'Legacy access key was not rotated during the first secure upgrade.'
    }
    if ($firstConfig.desktopPort -ne $desktopPort) {
        throw 'Installer did not persist the default Desktop relay port.'
    }
    if ([Environment]::GetEnvironmentVariable($desktopEnvName, 'User') -ne $originalDesktopEnv) {
        throw 'SkipStartup installation changed the user Desktop relay environment.'
    }

    & $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $packageDir 'install.ps1') `
        -InstallDir $installDir -Port $port -SkipStartup -SkipFirewall -SkipTunnel
    if ($LASTEXITCODE -ne 0) { throw "Second installer exit code: $LASTEXITCODE" }
    $secondConfig = Get-Content -Raw (Join-Path $installDir 'install.json') | ConvertFrom-Json
    if ($secondConfig.token -ne $firstConfig.token) {
        throw 'Secure upgrade did not preserve the current access key.'
    }
    if ($secondConfig.desktopPort -ne $desktopPort -or
        [Environment]::GetEnvironmentVariable($desktopEnvName, 'User') -ne $originalDesktopEnv) {
        throw 'Isolated upgrade changed Desktop relay configuration or user environment.'
    }

    $startScript = Join-Path $installDir 'start.vbs'
    $runner = Start-Process -FilePath $wscript -ArgumentList "`"$startScript`"" -PassThru

    $response = $null
    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
        Start-Sleep -Milliseconds 500
        try {
            $response = Invoke-WebRequest "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 2
            break
        } catch {}
    }
    if (-not $response) { throw 'Packaged service did not start.' }

    $health = $null
    for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
        Start-Sleep -Milliseconds 500
        try {
            $health = Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 2
            if ($health.appServerReady) { break }
        } catch {}
    }
    if (-not $health.appServerReady) {
        throw "Packaged service did not initialize App Server. Log: $(Join-Path $installDir 'codex-proxy.log')"
    }
    $desktopRelay = [Net.Sockets.TcpClient]::new()
    try {
        $desktopRelay.Connect('127.0.0.1', $desktopPort)
    } finally {
        $desktopRelay.Dispose()
    }

    $launchProcessIds = @($runner.Id) + @(
        Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object {
                $_.ParentProcessId -eq $runner.Id -or
                ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase))
            } |
            Select-Object -ExpandProperty ProcessId
    )
    $visibleWindows = Get-Process -Id $launchProcessIds -ErrorAction SilentlyContinue |
        Where-Object MainWindowHandle -NE 0
    if ($visibleWindows) { throw 'Packaged launcher opened a visible console window.' }

    $config = Get-Content -Raw (Join-Path $installDir 'install.json') | ConvertFrom-Json
    if ($response.Content -match [regex]::Escape($config.token) -or
        $response.Content -match 'legacy-exposed-token' -or
        $response.Content -match '\?token=') {
        throw 'Access key leaked into the generated page.'
    }
    $loginBody = @{ accessKey = $config.token } | ConvertTo-Json
    $loginResponse = Invoke-WebRequest "http://127.0.0.1:$port/api/auth/login" `
        -Method Post -ContentType 'application/json' -Body $loginBody `
        -SessionVariable webSession -UseBasicParsing
    if ($loginResponse.StatusCode -ne 200) { throw 'Packaged login failed.' }
    $authSession = Invoke-RestMethod "http://127.0.0.1:$port/api/auth/session" `
        -WebSession $webSession
    if (-not $authSession.authenticated) { throw 'Packaged auth session was not accepted.' }

    [pscustomobject]@{
        HttpStatus = $response.StatusCode
        Port = $port
        DesktopPort = $desktopPort
        HtmlBytes = $response.RawContentLength
        EmbeddedNode = (& (Join-Path $installDir 'runtime\node.exe') --version)
        VisibleLauncherWindows = 0
        AuthVersion = $config.authVersion
        AccessKeyRotated = $true
        NativeHostConnected = $health.nativeHostConnected
        AppServerReady = $health.appServerReady
        AuthenticatedSession = $authSession.authenticated
        PackageFiles = (Get-ChildItem $packageDir -Recurse -File | Measure-Object).Count
        ZipSha256 = (Get-FileHash $ZipPath -Algorithm SHA256).Hash
    }
} finally {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.ExecutablePath -and
            $_.ExecutablePath.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)
        } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($runner) { Stop-Process -Id $runner.Id -Force -ErrorAction SilentlyContinue }
    if (Test-Path $testRoot) { Remove-Item -LiteralPath $testRoot -Recurse -Force }
}
