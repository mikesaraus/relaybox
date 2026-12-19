# Relay Box updater for Windows: installs the latest release when it is newer than the one on this PC.
#
# Run it in PowerShell (a normal window is fine):
#   irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/update.ps1 | iex
# or from the installed copy:
#   powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\RelayBox\app\windows\update.ps1"
#
# Your files, settings, Telegram sign-in and drive are kept. To install the latest release even when this
# one is up to date, run  $env:RELAYBOX_FORCE = '1'  first.

& {
  if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    Write-Host 'This updater is for Windows. On a Linux server run: sudo relaybox-update' -ForegroundColor Red
    return
  }
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Repo = 'mikesaraus/relaybox'
  $Root = Join-Path $env:LOCALAPPDATA 'RelayBox'
  $App = Join-Path $Root 'app'

  # True when version $a is newer than version $b (both like 1.2.3).
  function Test-Newer([string]$a, [string]$b) {
    $va = $null; $vb = $null
    if ([version]::TryParse($a, [ref]$va) -and [version]::TryParse($b, [ref]$vb)) { return $va -gt $vb }
    $a -ne $b
  }

  function Update-RelayBox {
    if (-not (Test-Path (Join-Path $App 'src\main.js'))) {
      throw "Relay Box is not installed on this PC. Install it with: irm https://raw.githubusercontent.com/$Repo/main/windows/install.ps1 | iex"
    }
    $installed = (Get-Content -Raw (Join-Path $App 'package.json') | ConvertFrom-Json).version
    try {
      $release = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest" -UseBasicParsing `
        -Headers @{ 'User-Agent' = 'relaybox-update'; Accept = 'application/vnd.github+json' }
    } catch {
      throw 'Could not ask GitHub for the latest release. Check the internet connection and try again.'
    }
    $latest = "$($release.tag_name)".TrimStart('v')
    if (-not $latest) { throw 'GitHub did not name a latest release. Try again later.' }

    if (-not (Test-Newer $latest $installed) -and -not $env:RELAYBOX_FORCE) {
      Write-Host ''
      Write-Host "Relay Box $installed is up to date." -ForegroundColor Green
      return
    }
    Write-Host ''
    if ($latest -eq $installed) { Write-Host "Reinstalling Relay Box $latest" -ForegroundColor White }
    else { Write-Host "Updating Relay Box $installed to $latest" -ForegroundColor White }

    # The installer of that release, so the installer and the files it installs always match.
    $installer = Invoke-RestMethod "https://raw.githubusercontent.com/$Repo/v$latest/windows/install.ps1" -UseBasicParsing
    $env:RELAYBOX_UPDATE = '1'
    try { Invoke-Expression $installer } finally { Remove-Item env:RELAYBOX_UPDATE -ErrorAction SilentlyContinue }
  }

  try {
    Update-RelayBox
  } catch {
    Write-Host ''
    Write-Host "Relay Box update stopped: $($_.Exception.Message)" -ForegroundColor Red
  }
}
