param(
    [string]$Destination = ''
)

$ErrorActionPreference = 'Stop'
$extensionId = 'hehggadaopoacecdllhhajmbjkdcmajg'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $Destination) {
    $Destination = Join-Path $projectRoot 'vendor\codex-sidepanel'
}

$browserRoots = @(
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data')
) | Where-Object { Test-Path $_ }

$candidates = foreach ($browserRoot in $browserRoots) {
    Get-ChildItem $browserRoot -Directory -ErrorAction SilentlyContinue |
        ForEach-Object {
            $versions = Join-Path $_.FullName "Extensions\$extensionId"
            if (Test-Path $versions) {
                Get-ChildItem $versions -Directory -ErrorAction SilentlyContinue |
                    Where-Object { Test-Path (Join-Path $_.FullName 'codex-sidepanel\index.html') }
            }
        }
}

$extension = $candidates |
    Sort-Object { try { [version]($_.Name -replace '_0$') } catch { [version]'0.0' } } -Descending |
    Select-Object -First 1
if (-not $extension) {
    throw 'ChatGPT/Codex browser extension was not found in Edge or Chrome.'
}

$source = Join-Path $extension.FullName 'codex-sidepanel'
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
Copy-Item -Path (Join-Path $source '*') -Destination $Destination -Recurse -Force

$measure = Get-ChildItem $Destination -Recurse -File | Measure-Object Length -Sum
[pscustomobject]@{
    ExtensionVersion = $extension.Name -replace '_0$'
    Files = $measure.Count
    Bytes = $measure.Sum
    Destination = $Destination
}
