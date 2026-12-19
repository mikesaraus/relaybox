# Relay Box drive for Windows: shows your Relay Box buckets as folders on a drive letter in Explorer.
#
# Run it in PowerShell (no admin window needed; Windows asks once to allow the WinFsp driver):
#   irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install-drive.ps1 | iex
# or from a copy of the project:
#   powershell -ExecutionPolicy Bypass -File windows\install-drive.ps1
#
# It asks for your Relay Box address and S3 keys, then installs two free tools:
#   WinFsp  - the driver that lets programs add drives to Windows (https://winfsp.dev)
#   rclone  - talks to Relay Box over S3 and serves it as the drive (https://rclone.org)
# The drive shows 1 PB of space (Relay Box has no fixed limit) and comes back every time you sign in.
# Run it again to change the address, keys or drive letter. Remove it with uninstall.ps1.
param(
  [string]$Endpoint,
  [string]$AccessKey,
  [string]$SecretKey,
  [string]$Letter,
  [string]$Region = 'us-east-1',
  [string]$CacheSize = '10G'
)

& {
  if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    Write-Host 'This script sets up a drive on Windows. Run it on the Windows PC.' -ForegroundColor Red
    return
  }
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads in Windows PowerShell very slow
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Root = Join-Path $env:LOCALAPPDATA 'RelayBox'
  $DriveDir = Join-Path $Root 'drive'
  $BinDir = Join-Path $DriveDir 'bin'
  $Rclone = Join-Path $BinDir 'rclone.exe'
  $ConfFile = Join-Path $DriveDir 'rclone.conf'
  $SecretFile = Join-Path $DriveDir 'secret.dat'
  $SettingsFile = Join-Path $DriveDir 'settings.json'
  $Launcher = Join-Path $DriveDir 'start-drive.ps1'
  $ShortcutName = 'Relay Box drive'
  $Label = 'Relay Box'

  function Write-Step([string]$text) { Write-Host ''; Write-Host "==> $text" -ForegroundColor Cyan }
  function Write-Note([string]$text) { Write-Host "    $text" }
  function Write-Warn([string]$text) { Write-Host "    $text" -ForegroundColor Yellow }

  # Run a program and collect its output without PowerShell turning stderr lines into errors.
  function Invoke-Native([string]$exe, [string[]]$argv) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $out = & $exe @argv 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
    [pscustomobject]@{ Code = $LASTEXITCODE; Output = @($out) }
  }

  function Read-Value([string]$prompt, [string]$default) {
    $shown = if ($default) { "$prompt [$default]" } else { $prompt }
    $answer = Read-Host $shown
    if ($answer) { $answer.Trim() } else { $default }
  }

  function Read-Secret([string]$prompt) {
    $secure = Read-Host $prompt -AsSecureString
    [Net.NetworkCredential]::new('', $secure).Password
  }

  # "https://files.example.com/" -> "https://files.example.com"; $null when it is not an http(s) address.
  function ConvertTo-Endpoint([string]$value) {
    if (-not $value) { return $null }
    $value = $value.Trim()
    if ($value -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') { $value = "https://$value" }
    $uri = $null
    if (-not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri)) { return $null }
    if ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https') { return $null }
    $value.TrimEnd('/')
  }

  function Test-PrivateHost([string]$endpoint) {
    $hostName = ([Uri]$endpoint).Host
    $hostName -eq 'localhost' -or $hostName -match '^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)' -or $hostName -like '*.ts.net'
  }

  function Get-UsedLetters {
    $used = @([IO.DriveInfo]::GetDrives() | ForEach-Object { $_.Name.Substring(0, 1).ToUpper() })
    $used += @(Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue | ForEach-Object { $_.Name.ToUpper() })
    $used | Select-Object -Unique
  }

  function Get-FreeLetter([string]$preferred) {
    $used = Get-UsedLetters
    $order = @($preferred) + @('R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'Q', 'P', 'O', 'N', 'M', 'L', 'K', 'J', 'I', 'H', 'G')
    foreach ($l in $order) { if ($l -and $used -notcontains $l.ToUpper()) { return $l.ToUpper() } }
    $null
  }

  function Test-WinFsp {
    $dirs = @()
    $reg = Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\WinFsp', 'HKLM:\SOFTWARE\WinFsp' -Name InstallDir -ErrorAction SilentlyContinue
    if ($reg) { $dirs += @($reg | ForEach-Object { $_.InstallDir }) }
    if (${env:ProgramFiles(x86)}) { $dirs += Join-Path ${env:ProgramFiles(x86)} 'WinFsp' }
    $dirs += Join-Path $env:ProgramFiles 'WinFsp'
    foreach ($d in $dirs) {
      if (-not $d) { continue }
      if ((Test-Path (Join-Path $d 'bin\winfsp-x64.dll')) -or (Test-Path (Join-Path $d 'bin\winfsp-a64.dll'))) { return $true }
    }
    $false
  }

  function Install-WinFsp {
    if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
      Write-Note 'Installing WinFsp with winget. Windows will ask you to allow it.'
      $r = Invoke-Native 'winget.exe' @('install', '--id', 'WinFsp.WinFsp', '-e', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity')
      if (Test-WinFsp) { return }
      Write-Warn 'winget could not install WinFsp; downloading it directly instead.'
    }
    $release = Invoke-RestMethod 'https://api.github.com/repos/winfsp/winfsp/releases/latest' -UseBasicParsing -Headers @{ 'User-Agent' = 'relaybox-installer' }
    $asset = $release.assets | Where-Object { $_.name -like '*.msi' } | Select-Object -First 1
    if (-not $asset) { throw 'Could not find the WinFsp installer. Install it from https://winfsp.dev/rel/ and run this again.' }
    $msi = Join-Path $env:TEMP $asset.name
    Invoke-WebRequest $asset.browser_download_url -OutFile $msi -UseBasicParsing
    # Run it only when Windows confirms it is signed, unchanged, by a trusted publisher.
    $signature = Get-AuthenticodeSignature $msi
    if ($signature.Status -ne 'Valid') {
      Remove-Item $msi -Force -ErrorAction SilentlyContinue
      throw "The WinFsp download is not validly signed ($($signature.Status)), so it was not run. Install WinFsp from https://winfsp.dev/rel/ and run this again."
    }
    Write-Note "WinFsp installer signed by: $($signature.SignerCertificate.GetNameInfo('SimpleName', $false))"
    Write-Note 'Windows will ask you to allow the WinFsp installer.'
    try {
      Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/passive', '/norestart') -Verb RunAs -Wait
    } catch {
      throw 'WinFsp was not installed (the Windows permission prompt was declined). Run this again and choose Yes.'
    } finally {
      Remove-Item $msi -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-WinFsp)) { throw 'WinFsp did not install. Install it from https://winfsp.dev/rel/ and run this again.' }
  }

  # rclone comes from downloads.rclone.org and is checked against the checksums rclone publishes with the
  # same version on GitHub: a change on either site alone is caught.
  # The drive keeps copies of recently used files in its cache folder, decrypted (Telegram only ever gets the
  # encrypted pieces). Encrypt that folder for this Windows account with EFS where Windows offers it
  # (Pro, Enterprise, Education); elsewhere, say so, so BitLocker or Device Encryption can cover it.
  function Protect-CacheFolder([string]$cache) {
    New-Item -ItemType Directory -Force $cache | Out-Null
    $r = Invoke-Native 'cipher.exe' @('/e', '/s:' + $cache)
    if ($r.Code -eq 0) { Write-Note 'The drive cache is encrypted for your Windows account (EFS).'; return }
    Write-Warn "The drive keeps recently used files, decrypted, in $cache for up to an hour."
    Write-Warn 'This Windows edition cannot encrypt that folder on its own: turn on BitLocker or Device Encryption'
    Write-Warn '(Settings > Privacy & security > Device encryption) so nobody can read it from the disk.'
  }

  function Install-Rclone {
    $arch = switch ($env:PROCESSOR_ARCHITECTURE) { 'ARM64' { 'arm64' } 'AMD64' { 'amd64' } default { '386' } }
    $zip = Join-Path $env:TEMP "relaybox-rclone-$PID.zip"
    $unpacked = Join-Path $env:TEMP "relaybox-rclone-$PID"
    try {
      $release = Invoke-RestMethod 'https://api.github.com/repos/rclone/rclone/releases/latest' -UseBasicParsing -Headers @{ 'User-Agent' = 'relaybox-installer' }
      $version = "$($release.tag_name)"
      if ($version -notmatch '^v\d+\.\d+\.\d+$') { throw 'Could not find the latest rclone version.' }
      $name = "rclone-$version-windows-$arch.zip"
      $sumsAsset = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS' } | Select-Object -First 1
      if (-not $sumsAsset) { throw 'rclone published no checksums for its latest version; try again later.' }
      $sums = (Invoke-WebRequest $sumsAsset.browser_download_url -UseBasicParsing).Content
      if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
      $line = ($sums -split "`n") | Where-Object { $_.Trim().EndsWith("  $name") -or $_.Trim().EndsWith(" $name") } | Select-Object -First 1
      if (-not $line) { throw "rclone's checksums do not list $name." }
      $expected = ($line.Trim() -split '\s+')[0].ToLower()
      Invoke-WebRequest "https://downloads.rclone.org/$version/$name" -OutFile $zip -UseBasicParsing
      $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
      if ($actual -ne $expected) { throw 'The rclone download does not match its published checksum, so it was not used. Try again.' }
      Expand-Archive $zip -DestinationPath $unpacked -Force
      $exe = Get-ChildItem $unpacked -Recurse -Filter 'rclone.exe' | Select-Object -First 1
      if (-not $exe) { throw 'The rclone download did not contain rclone.exe.' }
      New-Item -ItemType Directory -Force $BinDir | Out-Null
      Copy-Item $exe.FullName $Rclone -Force
    } finally {
      Remove-Item $zip -Force -ErrorAction SilentlyContinue
      Remove-Item $unpacked -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  # The secret key is not written here: the drive starter passes it in, decrypted from secret.dat.
  function Write-RcloneConfig([string]$path, [string]$endpoint, [string]$accessKey, [string]$region) {
    $lines = @(
      '# Relay Box drive. The secret key lives in secret.dat, encrypted for your Windows account.',
      '[relaybox]',
      'type = s3',
      'provider = Other',
      "access_key_id = $accessKey",
      "endpoint = $endpoint",
      "region = $region",
      'force_path_style = true',
      'no_check_bucket = true',
      '# Files up to 1900M (Relay Box''s piece size) go up in one request, so each is one Telegram message',
      '# (with ENCRYPT_FILES=off, one file the Telegram app can open). Bigger ones go in parts, and every',
      '# part becomes a Telegram message: big parts keep those to a few messages.',
      'upload_cutoff = 1900M',
      'chunk_size = 256M',
      'upload_concurrency = 2'
    )
    [IO.File]::WriteAllText($path, ($lines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))
  }

  # Lists the buckets once, to catch a wrong address or key before the drive is added.
  function Test-RelayBox([string]$secret) {
    $env:RCLONE_CONFIG_RELAYBOX_SECRET_ACCESS_KEY = $secret
    try {
      $r = Invoke-Native $Rclone @('lsd', 'relaybox:', '--config', $ConfFile, '--contimeout', '10s', '--timeout', '30s', '--retries', '1', '--low-level-retries', '1')
    } finally {
      Remove-Item env:RCLONE_CONFIG_RELAYBOX_SECRET_ACCESS_KEY -ErrorAction SilentlyContinue
    }
    if ($r.Code -eq 0) { return $null }
    $text = $r.Output -join "`n"
    if ($text -match 'InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|403') { return 'Relay Box turned down the keys. Check the access key and secret key.' }
    if ($text -match 'refused|no such host|timeout|i/o timeout|unreachable|dial tcp') { return 'Could not reach Relay Box at that address. Check the address and that Relay Box is running.' }
    $last = ($r.Output | Where-Object { $_ } | Select-Object -Last 1)
    "Could not connect: $last"
  }

  function Stop-ProcessesMatching([string]$name, [string]$pattern) {
    if (-not (Get-Command Get-CimInstance -ErrorAction SilentlyContinue)) { return }
    Get-CimInstance Win32_Process -Filter "Name = '$name'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -like $pattern } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }

  function Stop-RelayBoxDrive {
    Stop-ProcessesMatching 'powershell.exe' '*start-drive.ps1*'
    Stop-ProcessesMatching 'rclone.exe' "*$ConfFile*"
    Start-Sleep -Milliseconds 800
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

  $LauncherScript = @'
# Mounts the Relay Box drive. Runs at sign-in from the "Relay Box drive" shortcut in your Startup folder.
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$s = Get-Content -Raw (Join-Path $dir 'settings.json') | ConvertFrom-Json
$secure = (Get-Content -Raw (Join-Path $dir 'secret.dat')).Trim() | ConvertTo-SecureString
$env:RCLONE_CONFIG_RELAYBOX_SECRET_ACCESS_KEY = [Net.NetworkCredential]::new('', $secure).Password
$log = Join-Path $dir 'drive.log'
if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) { Move-Item $log "$log.old" -Force }

# Wait (up to 2 minutes) for Relay Box to answer, so the drive does not open empty right after sign-in.
$deadline = (Get-Date).AddMinutes(2)
while ((Get-Date) -lt $deadline) {
  try { Invoke-WebRequest $s.endpoint -Method Head -UseBasicParsing -TimeoutSec 5 | Out-Null; break }
  catch { if ($_.Exception.Response) { break } }
  Start-Sleep -Seconds 3
}

$argv = @(
  'mount', 'relaybox:', "$($s.letter):",
  '--config', (Join-Path $dir 'rclone.conf'),
  '--volname', $s.label,
  '--vfs-cache-mode', 'full',
  '--vfs-cache-max-size', $s.cacheSize,
  # Recently opened files are kept, decrypted, in the cache folder; an hour keeps that window short.
  '--vfs-cache-max-age', '1h',
  '--cache-dir', (Join-Path $dir 'cache'),
  '--dir-cache-time', '30s',
  '--log-file', $log,
  '--log-level', 'NOTICE'
)
& (Join-Path $dir 'bin\rclone.exe') @argv
'@

  function Install-RelayBoxDrive {
    Write-Host ''
    Write-Host 'Relay Box drive for Windows' -ForegroundColor White

    $saved = $null
    if (Test-Path $SettingsFile) { $saved = Get-Content -Raw $SettingsFile | ConvertFrom-Json }
    $fromInstaller = [bool]$env:RELAYBOX_ENDPOINT

    $ep = ConvertTo-Endpoint $(if ($Endpoint) { $Endpoint } else { $env:RELAYBOX_ENDPOINT })
    $key = if ($AccessKey) { $AccessKey } else { $env:RELAYBOX_ACCESS_KEY }
    $secret = if ($SecretKey) { $SecretKey } else { $env:RELAYBOX_SECRET_KEY }
    $keepSecret = $false

    if (-not $ep) {
      Write-Step 'Your Relay Box'
      Write-Note 'The S3 address of your Relay Box, for example https://files.example.com'
      Write-Note '(it is shown under "Connect S3 tools" in the Relay Box web page).'
      while (-not $ep) {
        $ep = ConvertTo-Endpoint (Read-Value '    Address' $(if ($saved) { $saved.endpoint } else { '' }))
        if (-not $ep) { Write-Warn 'That does not look like a web address. Try again.' }
      }
    }
    if ($ep -like 'http://*' -and -not (Test-PrivateHost $ep)) {
      Write-Warn 'This address uses plain http, so files and keys travel unencrypted. Prefer https or Tailscale.'
    }
    if (-not $key) {
      while (-not $key) { $key = Read-Value '    Access key (S3_ACCESS_KEY)' $(if ($saved) { $saved.accessKey } else { '' }) }
    }
    if (-not $secret) {
      $hint = if ((Test-Path $SecretFile) -and $saved -and $saved.accessKey -eq $key) { ' (leave empty to keep the saved one)' } else { '' }
      while (-not $secret) {
        $secret = Read-Secret "    Secret key (S3_SECRET_KEY)$hint"
        if (-not $secret -and $hint) {
          $secret = [Net.NetworkCredential]::new('', ((Get-Content -Raw $SecretFile).Trim() | ConvertTo-SecureString)).Password
          $keepSecret = $true
        }
      }
    }

    $wanted = if ($Letter) { $Letter } elseif ($saved) { $saved.letter } else { 'R' }
    $wanted = $wanted.TrimEnd(':').ToUpper()

    Write-Step 'Stopping the old drive, if there is one'
    Stop-RelayBoxDrive

    $free = Get-FreeLetter $wanted
    if (-not $free) { throw 'There is no free drive letter. Disconnect a drive and run this again.' }
    if (-not $fromInstaller -or $free -ne $wanted) {
      while ($true) {
        $pick = (Read-Value '    Drive letter' $free).TrimEnd(':').ToUpper()
        if ($pick -match '^[D-Z]$' -and (Get-UsedLetters) -notcontains $pick) { $free = $pick; break }
        Write-Warn "$pick is not a free drive letter. Pick another (D to Z)."
      }
    }

    Write-Step 'Checking WinFsp (the driver that adds drives to Windows)'
    if (Test-WinFsp) { Write-Note 'Already installed.' } else { Install-WinFsp; Write-Note 'Installed.' }

    Write-Step 'Getting rclone'
    if (Test-Path $Rclone) { Write-Note 'Already here.' } else { Install-Rclone; Write-Note 'Downloaded.' }

    Write-Step 'Connecting to Relay Box'
    New-Item -ItemType Directory -Force $DriveDir | Out-Null
    Protect-CacheFolder (Join-Path $DriveDir 'cache')
    Write-RcloneConfig $ConfFile $ep $key $Region
    $problem = Test-RelayBox $secret
    if ($problem) { throw "$problem Nothing else was changed; run this again to retry." }
    Write-Note "Connected to $ep"

    if (-not $keepSecret) {
      ConvertTo-SecureString $secret -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path $SecretFile -Encoding Ascii
    }
    $settings = [ordered]@{ endpoint = $ep; accessKey = $key; letter = $free; label = $Label; cacheSize = $CacheSize; region = $Region }
    [IO.File]::WriteAllText($SettingsFile, ($settings | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
    [IO.File]::WriteAllText($Launcher, $LauncherScript, (New-Object Text.UTF8Encoding $false))

    Write-Step "Adding drive $free`:"
    New-StartupShortcut $ShortcutName $Launcher 'Mounts the Relay Box drive'
    Start-Hidden $Launcher
    $deadline = (Get-Date).AddSeconds(45)
    while ((Get-Date) -lt $deadline -and -not (Test-Path "$free`:\")) { Start-Sleep -Milliseconds 500 }
    if (-not (Test-Path "$free`:\")) {
      Write-Warn "The drive has not appeared yet. Its log is $DriveDir\drive.log"
      return
    }
    Write-Note "Drive $free`: ($Label) is ready. Your buckets are its folders."
    Write-Note 'It comes back each time you sign in to Windows (shortcut "Relay Box drive" in your Startup folder).'
    Write-Note 'A new top-level folder becomes a new bucket: use lowercase letters, numbers, dots and hyphens.'
    if (-not $fromInstaller) { Start-Process explorer.exe "$free`:\" }
  }

  try {
    Install-RelayBoxDrive
  } catch {
    Write-Host ''
    Write-Host "Relay Box drive setup stopped: $($_.Exception.Message)" -ForegroundColor Red
    if ($env:RELAYBOX_ENDPOINT) { throw }
  }
}
