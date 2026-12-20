# Run only on a disposable Windows runner, never against a developer profile.
param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:QD_RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Installer migration requires a disposable GitHub-hosted runner'
}
$old = 'Quota Deck Rust Preview'
$new = 'Quota Deck'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$oldDir = Join-Path $env:LOCALAPPDATA $old
$newDir = Join-Path $env:LOCALAPPDATA $new
$profileDir = Join-Path $env:LOCALAPPDATA 'io.github.moyf.quota-deck-rust\profile'
$binary = 'Quota Deck.exe'
$links = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('DesktopDirectory'))
$shell = New-Object -ComObject WScript.Shell

function Invoke-Setup([string]$File, [string]$Arguments = '/S') {
    $p = Start-Process $File -ArgumentList $Arguments -PassThru -WindowStyle Hidden
    if (!$p.WaitForExit(120000)) { $p.Kill($true); throw 'Installer timeout' }
    if ($p.ExitCode -ne 0) { throw "Installer exited $($p.ExitCode)" }
}
function Assert-Install([string]$Name, [string]$ExpectedVersion, [string]$Dir, [string]$binary = 'Quota Deck.exe') {
    $entry = Get-ItemProperty "$uninstall\$Name"
    if ($entry.DisplayName -cne $Name -or $entry.DisplayVersion -ne $ExpectedVersion -or $entry.MainBinaryName -cne $binary -or
        $entry.InstallLocation.Trim('"') -ne $Dir -or !(Test-Path "$Dir\$binary")) {
        throw "Wrong installation metadata: $Name $ExpectedVersion"
    }
    foreach ($folder in $links) {
        $path = Join-Path $folder "$Name.lnk"
        if (!(Test-Path $path) -or $shell.CreateShortcut($path).TargetPath -ne "$Dir\$binary") {
            throw "Incorrect shortcut: $path"
        }
    }
}

foreach ($path in @("$uninstall\$new", "$uninstall\$old", $oldDir, $newDir, $profileDir)) {
    if (Test-Path $path) { throw "Expected clean runner: $path" }
}
if ((Get-Item $Installer).VersionInfo.ProductName -cne $new) { throw 'Incorrect installer name' }
# The standard English MUI finish-page Run checkbox interpolates the NSIS Name.
$template = Get-Content 'target/release/nsis/x64/installer.nsi' -Raw
foreach ($line in @('!define PRODUCTNAME "Quota Deck"', 'Name "${PRODUCTNAME}"', '!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary')) {
    if (!$template.Contains($line)) { throw "Unexpected installer template: $line" }
}
$previous = Join-Path $env:RUNNER_TEMP 'qd-previous-0.5.1.exe'
Invoke-WebRequest 'https://github.com/Moyf/quota-deck/releases/download/v0.5.1/Quota-Deck-0.5.1-windows-x64-setup.exe' -OutFile $previous -MaximumRetryCount 2
if ((Get-FileHash $previous -Algorithm SHA256).Hash -ne '96e41f2f2fa6e6f931d31aff706614c18eba2aa7879b8c2f43dcc2a8e36c04ba') {
    throw 'Previous installer checksum mismatch'
}
Invoke-Setup $previous
Assert-Install $old '0.5.1' $oldDir 'quota-deck-tauri.exe'
New-Item -ItemType Directory $profileDir -Force | Out-Null
$sentinels = @('quota-history.jsonl', 'codex-network.json')
foreach ($file in $sentinels) { Set-Content "$profileDir\$file" '{}' -NoNewline }
# Default upgrade, then a same-version reinstall, both without a /D override.
foreach ($pass in 1, 2) {
    Invoke-Setup $Installer
    Assert-Install $new $Version $oldDir
    if ((Test-Path "$uninstall\$old") -or (Test-Path "$newDir\$binary")) { throw 'Side-by-side installation' }
    foreach ($folder in $links) {
        if (Test-Path "$folder\$old.lnk") { throw 'Old shortcut not migrated' }
    }
    foreach ($file in $sentinels) {
        if ((Get-Content "$profileDir\$file" -Raw) -cne '{}') { throw "Profile changed: $file" }
    }
}
node ../scripts/smoke-tauri-package.mjs "$oldDir\$binary"
if ($LASTEXITCODE) { throw 'Upgraded WebView failed' }
# Check the installed binary, not a build-directory copy. Smoke launches bypass
# the instance guard, so use a disposable local-session receiver instead of
# starting a live provider session on CI.
function Test-QuitCommand([string]$Exe) {
    foreach ($case in @(
        @{ Args = '--quit'; Expected = 0 },
        @{ Args = '--quit --smoke-test'; Expected = 2 }
    )) {
        $client = Start-Process -FilePath $Exe -ArgumentList $case.Args -WindowStyle Hidden -PassThru
        if (!$client.WaitForExit(20000) -or $client.ExitCode -ne $case.Expected) {
            throw "Unexpected result for $($case.Args)"
        }
    }
    $prefix = 'Local\io.github.moyf.quota-deck-tauri'
    $show = $null
    $quit = $null
    try {
        $created = $false
        $show = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset, "$prefix.show", [ref]$created)
        if (!$created) { throw 'Unexpected existing widget on the disposable runner' }
        $quit = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset, "$prefix.quit", [ref]$created)
        if (!$created) { throw 'Unexpected quit event on the disposable runner' }
        $client = Start-Process -FilePath $Exe -ArgumentList '--quit' -WindowStyle Hidden -PassThru
        if (!$quit.WaitOne(15000) -or $show.WaitOne(0) -or $client.HasExited) {
            throw 'Expected a quit signal, no activation and a wait for shutdown'
        }
    } finally {
        if ($quit) { $quit.Dispose() }
        if ($show) { $show.Dispose() }
    }
    if (!$client.WaitForExit(15000) -or $client.ExitCode -ne 0) {
        throw 'Quit command did not confirm shutdown'
    }
}
Test-QuitCommand (Join-Path $oldDir $binary)
# Avoid leaving a competing uninstall registration for the subsequent /D smoke.
Invoke-Setup "$oldDir\uninstall.exe" "/S _?=$oldDir"
if ((Test-Path "$uninstall\$new") -or (Test-Path "$oldDir\$binary")) { throw 'Removal failed' }

# Simulate the previously registered executable and a separate Electron install.
# The runner guard above is essential. Never synthesize these keys on a user's PC.
$legacy = Join-Path $env:LOCALAPPDATA 'Programs\Quota Deck Tauri'
$electron = Join-Path $env:LOCALAPPDATA 'Programs\Quota Deck'
$manufacturer = 'HKCU:\Software\github\Quota Deck'
foreach ($path in @($legacy, $electron, "$newDir\$binary", "$newDir\uninstall.exe")) {
    if (Test-Path $path) { throw "Unexpected fixture destination: $path" }
}
New-Item -ItemType Directory $legacy, "$electron\resources" | Out-Null
Set-Content "$electron\resources\app.asar" 'fixture'
Set-Content "$electron\$binary" 'unchanged' -NoNewline
Set-Content "$legacy\quota-deck-tauri.exe" 'previous'
Set-Content "$legacy\uninstall.exe" 'previous'
New-Item "$uninstall\$new" -Force | Out-Null
New-Item $manufacturer -Force | Out-Null
Set-Item $manufacturer -Value $legacy
Set-ItemProperty "$uninstall\$new" MainBinaryName 'quota-deck-tauri.exe'
Set-ItemProperty "$uninstall\$new" Publisher 'github'
Set-ItemProperty "$uninstall\$new" InstallLocation ('"' + $legacy + '"')
Set-ItemProperty "$uninstall\$new" UninstallString ('"' + $legacy + '\uninstall.exe"')
foreach ($folder in $links) {
    $shortcut = $shell.CreateShortcut("$folder\$new.lnk")
    $shortcut.TargetPath = "$electron\$binary"
    $shortcut.Save()
}
$conflict = Start-Process $Installer -ArgumentList "/S /D=$electron" -WindowStyle Hidden -Wait -PassThru
if (!$conflict.ExitCode) { throw 'Accepted Electron installation directory' }
Invoke-Setup $Installer
$entry = Get-ItemProperty "$uninstall\$new"
if ($entry.InstallLocation.Trim('"') -ne $newDir -or $entry.MainBinaryName -cne $binary -or
    !(Test-Path "$newDir\$binary") -or (Get-Content "$electron\$binary" -Raw) -cne 'unchanged') {
    throw 'Incorrect migration with Electron present'
}
$alternate = Join-Path $links[0] 'Quota Deck\Quota Deck.lnk'
if ($shell.CreateShortcut($alternate).TargetPath -ne "$newDir\$binary") { throw 'Missing alternate shortcut' }
Invoke-Setup "$newDir\uninstall.exe" "/S _?=$newDir"
foreach ($folder in $links) {
    if ($shell.CreateShortcut("$folder\$new.lnk").TargetPath -ne "$electron\$binary") {
        throw 'Electron shortcut changed'
    }
}
if (Test-Path $alternate) { throw 'Alternate shortcut left behind' }
