# Relay Box updater for Windows: installs the latest release when it is newer than the one on this PC,
# after checking its signature.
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
  # Releases are signed with this key (Ed25519, JWK "x"); scripts/release.js holds the same value.
  $ReleasePublicKey = '9zwLpxzOLHJ61SGn1U7MCWMg7CzX-L5nGZpLKo1i6eU'
  # SHA-256 of releases published before signing began (0.1.2), accepted without a signature.
  $PinnedSha256 = '19fc6c07857c3fe1e21e6d8e94f54b501e190ad887d05482bc37a767364e79fb,61f37356ac719183e3993a8569b1b5faab77902d2af89bfefae62eafaa2891ad'
  # verify-release.js: run with Node.js to check a downloaded release.
  $VerifyReleaseJs = @'
// verify-release.js FILE NAME SUMS SIG PUBLIC_KEY PINNED: checks a downloaded release file.
// SHA256SUMS must carry a valid Ed25519 signature by the release key, and FILE must match its line there.
// Releases from before signing began are accepted only by their exact SHA-256 (PINNED, comma-separated).
const fs = require('node:fs');
const c = require('node:crypto');
const [file, name, sums, sig, pub, pinned = ''] = process.argv.slice(2);
const fail = (msg) => { console.error(`    ${msg}`); process.exit(1); };
const hash = c.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
if (sig && fs.existsSync(sig) && fs.statSync(sig).size > 0) {
  if (!sums || !fs.existsSync(sums)) fail('The release checksums (SHA256SUMS) are missing.');
  const text = fs.readFileSync(sums);
  let good = false;
  try {
    const key = c.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    good = c.verify(null, text, key, Buffer.from(fs.readFileSync(sig, 'utf8').trim(), 'base64'));
  } catch { good = false; }
  if (!good) fail('The release signature is not valid: this download was not published by Relay Box.');
  const line = text.toString('utf8').split('\n').map((l) => l.trim()).find((l) => l.endsWith(`  ${name}`));
  if (!line || line.split(/\s+/)[0] !== hash) fail(`${name} does not match its signed checksum.`);
  console.log('signed');
} else if (pinned.split(',').includes(hash)) {
  console.log('pinned');
} else {
  fail('This release is not signed, so it cannot be checked. It was not installed.');
}
'@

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

    # The release itself, checked against its signature before anything in it runs. Its own installer then
    # installs it, so the installer and the files it installs always match.
    $node = (Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (-not $node) { throw 'Node.js is missing. Install Node.js 26 or newer from https://nodejs.org/en/download, then run this again.' }
    $staging = Join-Path $env:TEMP "relaybox-update-$PID"
    Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $staging | Out-Null
    try {
      $base = "https://github.com/$Repo/releases/download/v$latest"
      $zip = Join-Path $staging 'relaybox.zip'
      Invoke-WebRequest "$base/relaybox.zip" -OutFile $zip -UseBasicParsing
      $sums = Join-Path $staging 'SHA256SUMS'
      $sig = Join-Path $staging 'SHA256SUMS.sig'
      foreach ($pair in @(@("$base/SHA256SUMS", $sums), @("$base/SHA256SUMS.sig", $sig))) {
        try { Invoke-WebRequest $pair[0] -OutFile $pair[1] -UseBasicParsing } catch { Remove-Item $pair[1] -ErrorAction SilentlyContinue }
      }
      $verifier = Join-Path $staging 'verify-release.js'
      [IO.File]::WriteAllText($verifier, $VerifyReleaseJs, (New-Object Text.UTF8Encoding $false))
      $old = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try { $out = & $node $verifier $zip 'relaybox.zip' $sums $sig $ReleasePublicKey $PinnedSha256 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
      if ($LASTEXITCODE -ne 0) {
        $out | ForEach-Object { Write-Host "    $_" -ForegroundColor Yellow }
        throw 'The download could not be verified, so nothing was installed. Try again; if it keeps failing, report it.'
      }
      if (($out -join '').Trim() -eq 'signed') { Write-Host '    Signature and checksum verified.' }
      else { Write-Host '    Checksum verified (a release from before signing).' }
      $unpacked = Join-Path $staging 'unpacked'
      Expand-Archive $zip -DestinationPath $unpacked -Force
      $installer = Get-ChildItem $unpacked -Recurse -Depth 3 -Filter 'install.ps1' |
        Where-Object { $_.Directory.Name -eq 'windows' } | Select-Object -First 1
      if (-not $installer) { throw 'The release has no Windows installer.' }
      $env:RELAYBOX_UPDATE = '1'
      $env:RELAYBOX_SOURCE = Split-Path $installer.DirectoryName -Parent
      # Run as text, like the install command (irm | iex), so PowerShell's script policy does not block it.
      try { Invoke-Expression (Get-Content -Raw $installer.FullName) }
      finally { Remove-Item env:RELAYBOX_UPDATE, env:RELAYBOX_SOURCE -ErrorAction SilentlyContinue }
    } finally {
      Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  try {
    Update-RelayBox
  } catch {
    Write-Host ''
    Write-Host "Relay Box update stopped: $($_.Exception.Message)" -ForegroundColor Red
  }
}
