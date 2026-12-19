# Relay Box for Windows: installs Relay Box on this PC, signs it in to Telegram, starts it in the
# background at every sign-in, and adds your storage to Explorer as a drive.
#
# Run it in PowerShell (a normal window is fine):
#   irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install.ps1 | iex
# or from a copy of the project:
#   powershell -ExecutionPolicy Bypass -File windows\install.ps1
#
# Needs Node.js 26 or newer. To update Relay Box later, run windows\update.ps1 (it runs this installer
# when a newer release is out), or run this again: your files, settings and Telegram sign-in are kept.
# Everything lives in %LOCALAPPDATA%\RelayBox.

# Where the installer gets Relay Box: the latest release (packages included), or the latest code when no
# release is published yet. For one run you can point it elsewhere (a folder or a .zip):
#   $env:RELAYBOX_SOURCE = 'C:\path\to\relaybox'
$RelayBoxSource = 'https://github.com/mikesaraus/relaybox/releases/latest/download/relaybox.zip'
$RelayBoxFallback = 'https://github.com/mikesaraus/relaybox/archive/refs/heads/main.zip'

& {
  if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    Write-Host 'This installer is for Windows.' -ForegroundColor Red
    return
  }
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $MinNode = 26
  $Root = Join-Path $env:LOCALAPPDATA 'RelayBox'
  $App = Join-Path $Root 'app'
  $EnvFile = Join-Path $Root '.env'
  $Session = Join-Path $Root 'data\session.txt'
  $Launcher = Join-Path $Root 'start-server.ps1'
  $ShortcutName = 'Relay Box'
  $AppParts = @('package.json', 'package-lock.json', 'README.md', 'src', 'public', 'scripts', 'windows', 'node_modules')
  $ScriptDir = $PSScriptRoot
  # Set by windows\update.ps1: no browser or Explorer windows, and no new drive unless there was one.
  $Updating = $env:RELAYBOX_UPDATE -eq '1'

  function Write-Step([string]$text) { Write-Host ''; Write-Host "==> $text" -ForegroundColor Cyan }
  function Write-Note([string]$text) { Write-Host "    $text" }
  function Write-Warn([string]$text) { Write-Host "    $text" -ForegroundColor Yellow }

  function Invoke-Native([string]$exe, [string[]]$argv) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $out = & $exe @argv 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
    [pscustomobject]@{ Code = $LASTEXITCODE; Output = @($out) }
  }

  # Node.js check. Returns the path to node.exe, or $null after explaining how to install it.
  function Find-Node {
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $reason = $null
    if (-not $node) {
      $reason = 'Node.js is not installed (or this window was opened before it was installed).'
    } else {
      $version = ((Invoke-Native $node.Source @('--version')).Output -join '').Trim().TrimStart('v')
      $major = 0
      [void][int]::TryParse(($version -split '\.')[0], [ref]$major)
      if ($major -lt $MinNode) { $reason = "This PC has Node.js $version, which is too old." }
    }
    if (-not $reason) { return $node.Source }
    Write-Host ''
    Write-Host "Relay Box needs Node.js $MinNode or newer." -ForegroundColor Red
    Write-Host $reason -ForegroundColor Red
    Write-Host ''
    Write-Host 'To fix it:'
    Write-Host "  1. Download Node.js $MinNode (LTS) for Windows from  https://nodejs.org/en/download"
    Write-Host '     Pick the Windows Installer (.msi) and run it. The default options are fine.'
    Write-Host '     Or install it from PowerShell:  winget install OpenJS.NodeJS.LTS'
    Write-Host '  2. Close this PowerShell window and open a new one.'
    Write-Host '  3. Run the Relay Box install command again.'
    $null
  }

  # Folder or zip to install from: this script's own project folder, $env:RELAYBOX_SOURCE, or the download address.
  function Get-SourceSpec {
    if ($env:RELAYBOX_SOURCE) { return $env:RELAYBOX_SOURCE }
    if ($ScriptDir) {
      $here = Split-Path $ScriptDir -Parent
      if ((Test-Path (Join-Path $here 'package.json')) -and (Test-Path (Join-Path $here 'src\main.js'))) { return $here }
    }
    $RelayBoxSource
  }

  # Unpacks or downloads the source into a staging folder and returns the folder holding package.json.
  function Get-Source([string]$spec, [string]$staging) {
    New-Item -ItemType Directory -Force $staging | Out-Null
    if (Test-Path $spec -PathType Container) { return (Resolve-Path $spec).Path }
    $zip = $spec
    if (-not (Test-Path $spec -PathType Leaf)) {
      $zip = Join-Path $staging 'relaybox.zip'
      Write-Note "Downloading $spec"
      try {
        Invoke-WebRequest $spec -OutFile $zip -UseBasicParsing
      } catch {
        if ($spec -ne $RelayBoxSource) { throw }
        Write-Note 'No release is published yet; getting the latest code instead.'
        Invoke-WebRequest $RelayBoxFallback -OutFile $zip -UseBasicParsing
      }
    }
    Expand-Archive $zip -DestinationPath (Join-Path $staging 'unpacked') -Force
    $pkg = Get-ChildItem (Join-Path $staging 'unpacked') -Recurse -Filter 'package.json' -Depth 2 |
      Where-Object { Test-Path (Join-Path $_.DirectoryName 'src\main.js') } | Select-Object -First 1
    if (-not $pkg) { throw "That download is not a Relay Box project: $spec" }
    $pkg.DirectoryName
  }

  function Copy-AppFiles([string]$from, [string]$to) {
    New-Item -ItemType Directory -Force $to | Out-Null
    foreach ($part in $AppParts) {
      $item = Join-Path $from $part
      if (Test-Path $item) { Copy-Item $item -Destination $to -Recurse -Force }
    }
  }

  function Stop-ProcessesMatching([string]$name, [string]$pattern) {
    if (-not (Get-Command Get-CimInstance -ErrorAction SilentlyContinue)) { return }
    Get-CimInstance Win32_Process -Filter "Name = '$name'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -like $pattern } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }

  function Stop-RelayBoxServer {
    Stop-ProcessesMatching 'powershell.exe' '*start-server.ps1*'
    Stop-ProcessesMatching 'node.exe' "*$App\src\main.js*"
    Start-Sleep -Milliseconds 800
  }

  function New-RandomText([int]$length, [string]$alphabet) {
    $bytes = New-Object byte[] ($length * 2)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $out = New-Object Text.StringBuilder
    foreach ($b in $bytes) {
      if ($b -lt (256 - (256 % $alphabet.Length))) { [void]$out.Append($alphabet[$b % $alphabet.Length]) }
      if ($out.Length -eq $length) { break }
    }
    if ($out.Length -lt $length) { return New-RandomText $length $alphabet }
    $out.ToString()
  }

  function New-HexKey {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    -join ($bytes | ForEach-Object { $_.ToString('x2') })
  }

  # .env values are quoted with a quote character the value does not contain.
  function Format-EnvValue([string]$value) {
    if ($value -match '^[A-Za-z0-9_.@:/+=-]*$') { return $value }
    # Single quotes first: inside them nothing is treated specially (double quotes expand \n).
    foreach ($q in @("'", '"', '`')) { if (-not $value.Contains($q)) { return "$q$value$q" } }
    throw 'That value uses all three quote characters (" '' `). Leave one of them out.'
  }

  function Read-EnvFile([string]$path) {
    $values = @{}
    foreach ($line in (Get-Content $path)) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
        $v = $Matches[2]
        if ($v.Length -ge 2 -and $v[0] -eq $v[-1] -and '"''`'.Contains([string]$v[0])) { $v = $v.Substring(1, $v.Length - 2) }
        $values[$Matches[1]] = $v
      }
    }
    $values
  }

  function Test-PortFree([int]$port) {
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), $port
    try { $listener.Start(); $true } catch { $false } finally { try { $listener.Stop() } catch { } }
  }

  function Read-Secret([string]$prompt) {
    $secure = Read-Host $prompt -AsSecureString
    [Net.NetworkCredential]::new('', $secure).Password
  }

  # Asks for the Telegram keys and a password, makes up the rest, and writes the .env file.
  function New-EnvFile([string]$path) {
    Write-Note 'Relay Box needs your Telegram API keys. Get them once at https://my.telegram.org'
    Write-Note '(sign in, then "API development tools"). They stay on this PC.'
    $apiId = ''
    while ($apiId -notmatch '^\d+$') { $apiId = (Read-Host '    api_id').Trim() }
    $apiHash = ''
    while ($apiHash -notmatch '^[0-9a-fA-F]{32}$') {
      $apiHash = (Read-Secret '    api_hash (hidden as you type)').Trim()
      if ($apiHash -notmatch '^[0-9a-fA-F]{32}$') { Write-Warn 'The api_hash is 32 letters and numbers (0-9, a-f). Try again.' }
    }
    Write-Host ''
    Write-Note 'Relay Box keeps your files in a private Telegram channel it creates. What should it be called?'
    Write-Note '(Used only when the channel is created. You can rename it in Telegram later.)'
    $defaultTitle = 'Relay Box Storage'
    $title = ''
    while (-not $title) {
      $title = (Read-Host "    Channel name [$defaultTitle]").Trim()
      if (-not $title) { $title = $defaultTitle }
      if ($title.Length -gt 128) { Write-Warn 'Telegram allows up to 128 characters. Try a shorter name.'; $title = '' }
    }
    Write-Host ''
    Write-Note 'Choose a password for the Relay Box web page.'
    $password = Read-Secret '    Password (leave empty to have one made up for you)'
    $made = $false
    if (-not $password) { $password = New-RandomText 20 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; $made = $true }
    $port = 8080
    while (-not (Test-PortFree $port) -and $port -lt 8100) { $port++ }
    $lines = @(
      '# Relay Box settings.',
      '# KEEP A COPY OF THIS FILE SOMEWHERE SAFE. Without ENCRYPTION_KEY your files in Telegram cannot be read.',
      "TG_API_ID=$apiId",
      "TG_API_HASH=$apiHash",
      "TG_CHANNEL_TITLE=$(Format-EnvValue $title)",
      "S3_ACCESS_KEY=$(New-RandomText 20 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')",
      "S3_SECRET_KEY=$(New-RandomText 40 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')",
      "ENCRYPTION_KEY=$(New-HexKey)",
      "WEB_PASSWORD=$(Format-EnvValue $password)",
      "PORT=$port"
    )
    New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
    [IO.File]::WriteAllText($path, ($lines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))
    if ($made) { $password } else { $null }
  }

  function New-StartupShortcut([string]$name, [string]$script, [string]$description) {
    $startup = [Environment]::GetFolderPath('Startup')
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $startup "$name.lnk"))
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
    $link.WorkingDirectory = Split-Path $script
    $link.WindowStyle = 7
    $link.Description = $description
    $link.Save()
  }

  function Start-Hidden([string]$script) {
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Start-Process $ps -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$script`"") -WindowStyle Hidden
  }

  function Get-LauncherScript([string]$nodePath) {
    @'
# Starts the Relay Box server in the background. Runs at sign-in from the "Relay Box" shortcut in your Startup folder.
$root = $PSScriptRoot
$node = '__NODE__'
if (-not (Test-Path $node)) { $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source }
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force $logs | Out-Null
Start-Process $node -ArgumentList ('"' + (Join-Path $root 'app\src\main.js') + '"') -WorkingDirectory $root -NoNewWindow `
  -RedirectStandardOutput (Join-Path $logs 'server.log') -RedirectStandardError (Join-Path $logs 'server-errors.log')
'@.Replace('__NODE__', $nodePath.Replace("'", "''"))
  }

  function Wait-ForServer([int]$port, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
      try { Invoke-WebRequest "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 3 | Out-Null; return $true }
      catch { if ($_.Exception.Response) { return $true } }
      Start-Sleep -Milliseconds 700
    }
    $false
  }

  function Install-RelayBox {
    Write-Host ''
    Write-Host 'Relay Box for Windows' -ForegroundColor White

    Write-Step 'Checking Node.js'
    $node = Find-Node
    if (-not $node) { return }
    $npm = Join-Path (Split-Path $node) 'npm.cmd'
    if (-not (Test-Path $npm)) { $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
    if (-not $npm) { throw 'npm did not come with this Node.js. Reinstall Node.js from https://nodejs.org/en/download' }
    Write-Note "Node.js $(((Invoke-Native $node @('--version')).Output -join '').Trim()) found."

    Write-Step 'Getting Relay Box'
    $spec = Get-SourceSpec
    $staging = Join-Path $env:TEMP "relaybox-install-$PID"
    try {
      $source = Get-Source $spec $staging
      $sameFolder = (Test-Path $App) -and ((Resolve-Path $source).Path.TrimEnd('\') -eq (Resolve-Path $App).Path.TrimEnd('\'))
      Stop-RelayBoxServer
      if (-not $sameFolder) {
        $next = Join-Path $Root 'app.new'
        Remove-Item $next -Recurse -Force -ErrorAction SilentlyContinue
        Copy-AppFiles $source $next
        Remove-Item $App -Recurse -Force -ErrorAction SilentlyContinue
        Move-Item $next $App
      }
    } finally {
      Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Note "Installed in $App"

    Write-Step 'Installing what Relay Box needs (npm)'
    if (Test-Path (Join-Path $App 'node_modules\telegram')) {
      Write-Note 'Already included in the release.'
    } else {
      $npmArgs = if (Test-Path (Join-Path $App 'package-lock.json')) { @('ci') } else { @('install') }
      $npmArgs += @('--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error')
      Push-Location $App
      try { $r = Invoke-Native $npm $npmArgs } finally { Pop-Location }
      if ($r.Code -ne 0) { $r.Output | Select-Object -Last 15 | ForEach-Object { Write-Warn $_ }; throw 'npm could not install the packages Relay Box needs.' }
      Write-Note 'Done.'
    }

    Write-Step 'Settings'
    $madePassword = $null
    if (Test-Path $EnvFile) { Write-Note "Keeping your settings in $EnvFile" } else { $madePassword = New-EnvFile $EnvFile }
    $cfg = Read-EnvFile $EnvFile
    $port = if ($cfg['PORT']) { [int]$cfg['PORT'] } else { 8080 }

    if (-not ((Test-Path $Session) -and (Get-Item $Session).Length -gt 0)) {
      Write-Step 'Signing in to Telegram'
      Write-Note 'Telegram sends a code to your Telegram app. Relay Box stores your files in a private channel it creates.'
      Push-Location $Root
      try { & $node (Join-Path $App 'scripts\login.js') } finally { Pop-Location }
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path $Session)) { throw 'Telegram sign-in did not finish. Run the install command again to retry.' }
    }

    Write-Step 'Starting Relay Box'
    [IO.File]::WriteAllText($Launcher, (Get-LauncherScript $node), (New-Object Text.UTF8Encoding $false))
    New-StartupShortcut $ShortcutName $Launcher 'Starts Relay Box in the background'
    Start-Hidden $Launcher
    if (-not (Wait-ForServer $port 40)) {
      Get-Content (Join-Path $Root 'logs\server-errors.log'), (Join-Path $Root 'logs\server.log') -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Warn $_ }
      throw "Relay Box did not start. Its logs are in $Root\logs"
    }
    Write-Note "Running at http://127.0.0.1:$port (starts by itself when you sign in to Windows)."

    $drive = $null
    $driveSettings = Join-Path $Root 'drive\settings.json'
    $driveOk = $false
    if ($Updating -and -not (Test-Path $driveSettings)) {
      Write-Note 'No Relay Box drive was set up, so none is added. Add one with windows\install-drive.ps1.'
    } else {
      Write-Step 'Adding the Relay Box drive'
      $driveScript = Join-Path $App 'windows\install-drive.ps1'
      $env:RELAYBOX_ENDPOINT = "http://127.0.0.1:$port"
      $env:RELAYBOX_ACCESS_KEY = $cfg['S3_ACCESS_KEY']
      $env:RELAYBOX_SECRET_KEY = $cfg['S3_SECRET_KEY']
      try {
        & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $driveScript
        $driveOk = $LASTEXITCODE -eq 0
      } finally {
        Remove-Item env:RELAYBOX_ENDPOINT, env:RELAYBOX_ACCESS_KEY, env:RELAYBOX_SECRET_KEY -ErrorAction SilentlyContinue
      }
    }
    if ($driveOk -and (Test-Path $driveSettings)) { $drive = (Get-Content -Raw $driveSettings | ConvertFrom-Json).letter }

    Write-Host ''
    $version = (Get-Content -Raw (Join-Path $App 'package.json') | ConvertFrom-Json).version
    if ($Updating) { Write-Host "Relay Box is updated to $version." -ForegroundColor Green }
    else { Write-Host "Relay Box $version is installed." -ForegroundColor Green }
    Write-Note "Web page:   http://127.0.0.1:$port"
    if ($madePassword) { Write-Note "Password:   $madePassword   (write it down; it is also in $EnvFile)" }
    if ($drive) { Write-Note "Drive:      $drive`: in Explorer (Relay Box)" } elseif (-not $Updating -or (Test-Path $driveSettings)) { Write-Warn 'The drive was not added. Run windows\install-drive.ps1 from the app folder to try again.' }
    Write-Note "S3 keys:    in $EnvFile (for other apps that use S3)"
    Write-Host ''
    Write-Warn "Back up $EnvFile and the data folder next to it. Without them your files in Telegram cannot be read."
    Write-Note 'To update:  irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/update.ps1 | iex'
    Write-Note 'To remove:  irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/uninstall.ps1 | iex'
    if (-not $Updating) {
      Start-Process "http://127.0.0.1:$port/"
      if ($drive) { Start-Process explorer.exe "$drive`:\" }
    }
  }

  try {
    Install-RelayBox
  } catch {
    Write-Host ''
    Write-Host "Relay Box setup stopped: $($_.Exception.Message)" -ForegroundColor Red
  }
}
