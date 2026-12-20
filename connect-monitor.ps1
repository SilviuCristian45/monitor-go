<#
.SYNOPSIS
  Deschide tunelul SSH securizat către Service Monitor și deschide interfața în browser.
.EXAMPLE
  .\connect-monitor.ps1
  .\connect-monitor.ps1 -KeyPath "E:\chei-ssh\ssh-key-2026-11-13.key"
#>
param(
    [string]$ServerHost = "141.147.0.189",
    [string]$ServerUser = "ubuntu",
    [int]$LocalPort = 8787,
    [int]$RemotePort = 8787,
    [string]$KeyPath = "$env:USERPROFILE\.ssh\oracle.key",
    [string]$FallbackKeyPath = "E:\chei-ssh\ssh-key-2026-11-13.key",
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"

# Dacă cheia nu e încă în %USERPROFILE%\.ssh\, o copiază automat de la FallbackKeyPath și setează permisiunile
if (-not (Test-Path $KeyPath)) {
    if (Test-Path $FallbackKeyPath) {
        $sshDir = Split-Path -Parent $KeyPath
        if (-not (Test-Path $sshDir)) {
            New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
        }
        Copy-Item -Path $FallbackKeyPath -Destination $KeyPath -Force
        Write-Host "Cheia a fost copiată în $KeyPath" -ForegroundColor Cyan
    } else {
        Write-Error "Nu am găsit cheia SSH la '$KeyPath' (nici la '$FallbackKeyPath'). Specifică -KeyPath."
        exit 1
    }
}

# Asigură permisiuni stricte pe cheia privată (cerut de OpenSSH pe Windows)
icacls $KeyPath /inheritance:r | Out-Null
icacls $KeyPath /grant:r "$($env:USERNAME):R" | Out-Null

$url = "http://127.0.0.1:$LocalPort"
Write-Host "Deschid tunelul SSH către $ServerUser@$ServerHost ..." -ForegroundColor Green
Write-Host "Interfața va fi disponibilă la: $url" -ForegroundColor Yellow
Write-Host "Lasă această fereastră deschisă cât folosești monitorul (Ctrl+C pentru oprire)." -ForegroundColor DarkGray

if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
        param($targetUrl)
        Start-Sleep -Seconds 2
        Start-Process $targetUrl
    } -ArgumentList $url | Out-Null
}

ssh -i $KeyPath `
    -N `
    -o ServerAliveInterval=60 `
    -o ServerAliveCountMax=3 `
    -o ExitOnForwardFailure=yes `
    -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" `
    "${ServerUser}@${ServerHost}"
