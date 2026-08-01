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

    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()

    & $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $packageDir 'install.ps1') `
        -InstallDir $installDir -Port $port -SkipStartup -SkipFirewall -SkipTunnel
    if ($LASTEXITCODE -ne 0) { throw "Installer exit code: $LASTEXITCODE" }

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
    if ($response.Content -notmatch [regex]::Escape($config.token)) {
        throw 'Generated token was not injected into the page.'
    }

    [pscustomobject]@{
        HttpStatus = $response.StatusCode
        Port = $port
        HtmlBytes = $response.RawContentLength
        EmbeddedNode = (& (Join-Path $installDir 'runtime\node.exe') --version)
        VisibleLauncherWindows = 0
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
