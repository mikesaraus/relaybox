# Removes Relay Box from this Windows PC: the drive, the background server and the startup shortcuts.
#
#   irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/uninstall.ps1 | iex
# or:
#   powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\RelayBox\app\windows\uninstall.ps1"
#
# Your settings (.env, which holds the encryption key) and data folder are kept unless you type DELETE
# when asked. Your files in Telegram are never touched. WinFsp stays installed (remove it from
# Settings > Apps if nothing else uses it).

& {
  if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    Write-Host 'This script is for Windows.' -ForegroundColor Red
    return
  }
  $ErrorActionPreference = 'Stop'
  $Root = Join-Path $env:LOCALAPPDATA 'RelayBox'

  function Write-Note([string]$text) { Write-Host "    $text" }

  function Stop-ProcessesMatching([string]$name, [string]$pattern) {
    Get-CimInstance Win32_Process -Filter "Name = '$name'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -like $pattern } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }

  try {
    Write-Host ''
    Write-Host 'Removing Relay Box' -ForegroundColor White

    Stop-ProcessesMatching 'powershell.exe' '*start-drive.ps1*'
    Stop-ProcessesMatching 'rclone.exe' "*$Root\drive\*"
    Stop-ProcessesMatching 'powershell.exe' '*start-server.ps1*'
    Stop-ProcessesMatching 'node.exe' "*$Root\app\src\main.js*"
    Start-Sleep -Seconds 1
    Write-Note 'Stopped the drive and the server.'

    $startup = [Environment]::GetFolderPath('Startup')
    foreach ($name in @('Relay Box', 'Relay Box drive')) {
      Remove-Item (Join-Path $startup "$name.lnk") -Force -ErrorAction SilentlyContinue
    }
    Write-Note 'Removed the startup shortcuts.'

    foreach ($part in @('app', 'app.new', 'drive', 'logs', 'start-server.ps1')) {
      Remove-Item (Join-Path $Root $part) -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Note 'Removed the program files, the drive cache and the logs.'

    $kept = @('.env', 'data') | Where-Object { Test-Path (Join-Path $Root $_) }
    if ($kept) {
      Write-Host ''
      Write-Host "Your settings and data are still in $Root" -ForegroundColor Yellow
      Write-Note 'Keep them to reinstall later with everything in place. Deleting them makes the files'
      Write-Note 'Relay Box stored in Telegram unreadable for good (unless you have a copy of .env and data).'
      $answer = Read-Host '    Type DELETE to delete them too, or press Enter to keep them'
      if ($answer -ceq 'DELETE') {
        Remove-Item $Root -Recurse -Force
        Write-Note 'Deleted.'
      } else {
        Write-Note 'Kept.'
      }
    } elseif (Test-Path $Root) {
      Remove-Item $Root -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host ''
    Write-Host 'Relay Box is removed.' -ForegroundColor Green
  } catch {
    Write-Host ''
    Write-Host "Could not finish removing Relay Box: $($_.Exception.Message)" -ForegroundColor Red
  }
}
