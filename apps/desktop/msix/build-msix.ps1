param(
  [string]$Version = "",
  [string]$ExecutablePath = "",
  [string]$PluginDllPath = "",
  [string]$OutputDir = "",
  [string]$PackageIdentityName = "ENJOYTRUCKERS.Desktop",
  [string]$Publisher = "CN=ENJOYTRUCKERS",
  [string]$PublisherDisplayName = "ENJOYTRUCKERS",
  [switch]$SelfSignTest
)

$ErrorActionPreference = 'Stop'

$MsixDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DesktopDir = Split-Path -Parent $MsixDir
$TauriDir = Join-Path $DesktopDir 'src-tauri'
$IconsDir = Join-Path $TauriDir 'icons'

if (-not $Version) {
  $pkgJson = Get-Content (Join-Path $DesktopDir 'package.json') -Raw | ConvertFrom-Json
  $Version = [string]$pkgJson.version
}

$CleanVer = ($Version -replace '^v', '').Split('-')[0]
$VerParts = $CleanVer.Split('.')
if ($VerParts.Count -lt 3) {
  throw "Invalid semantic version for MSIX: $Version"
}
$MsixVersion = "$($VerParts[0]).$($VerParts[1]).$($VerParts[2]).0"

if (-not $ExecutablePath) {
  $candidates = @(
    (Join-Path $TauriDir 'target\x86_64-pc-windows-msvc\release\desktop.exe'),
    (Join-Path $TauriDir 'target\release\desktop.exe'),
    (Join-Path $TauriDir 'target\release\ENJOYTRUCKERS.exe')
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) {
      $ExecutablePath = $c
      break
    }
  }
}

if (-not $ExecutablePath -or -not (Test-Path $ExecutablePath)) {
  throw "Built Tauri executable not found. Run 'npx tauri build --no-bundle --features store' first or pass -ExecutablePath."
}

if (-not $PluginDllPath) {
  $bundledCandidate = Join-Path $TauriDir 'resources\enjoy_telemetry.dll'
  if (Test-Path $bundledCandidate) {
    $PluginDllPath = $bundledCandidate
  }
}

if (-not $OutputDir) {
  $OutputDir = Join-Path $TauriDir 'target\msix'
}
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$StageDir = Join-Path $OutputDir 'staging'
if (Test-Path $StageDir) {
  Remove-Item -Recurse -Force $StageDir
}
$StageAssets = Join-Path $StageDir 'Assets'
$StageResources = Join-Path $StageDir 'resources'
New-Item -ItemType Directory -Force -Path $StageDir, $StageAssets, $StageResources | Out-Null

Copy-Item -Force $ExecutablePath (Join-Path $StageDir 'ENJOYTRUCKERS.exe')

$ReadmeSrc = Join-Path $TauriDir 'resources\README.txt'
if (Test-Path $ReadmeSrc) {
  Copy-Item -Force $ReadmeSrc (Join-Path $StageResources 'README.txt')
}
if ($PluginDllPath -and (Test-Path $PluginDllPath)) {
  Copy-Item -Force $PluginDllPath (Join-Path $StageResources 'enjoy_telemetry.dll')
  Write-Host "Staged telemetry plugin DLL from: $PluginDllPath"
} else {
  Write-Warning "enjoy_telemetry.dll not found at '$PluginDllPath'; MSIX will rely on manual placement."
}

$RequiredAssets = @(
  'Square44x44Logo.png',
  'Square71x71Logo.png',
  'Square150x150Logo.png',
  'Square310x310Logo.png',
  'StoreLogo.png'
)
foreach ($asset in $RequiredAssets) {
  $src = Join-Path $IconsDir $asset
  if (-not (Test-Path $src)) {
    throw "Missing required MSIX icon asset: $src"
  }
  Copy-Item -Force $src (Join-Path $StageAssets $asset)
}

$TemplatePath = Join-Path $MsixDir 'AppxManifest.xml.template'
$ManifestXml = Get-Content $TemplatePath -Raw -Encoding UTF8
$Esc = [System.Security.SecurityElement]
$ManifestXml = $ManifestXml.Replace('{{PACKAGE_IDENTITY_NAME}}', $Esc::Escape($PackageIdentityName))
$ManifestXml = $ManifestXml.Replace('{{PACKAGE_PUBLISHER}}', $Esc::Escape($Publisher))
$ManifestXml = $ManifestXml.Replace('{{PUBLISHER_DISPLAY_NAME}}', $Esc::Escape($PublisherDisplayName))
$ManifestXml = $ManifestXml.Replace('{{MSIX_VERSION}}', $Esc::Escape($MsixVersion))
Set-Content -Path (Join-Path $StageDir 'AppxManifest.xml') -Value $ManifestXml -Encoding UTF8

function Find-WindowsSdkTool([string]$ToolName) {
  $inPath = Get-Command $ToolName -ErrorAction SilentlyContinue
  if ($inPath) { return $inPath.Source }
  $sdkBins = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending
  foreach ($dir in $sdkBins) {
    $candidate = Join-Path $dir.FullName "x64\$ToolName"
    if (Test-Path $candidate) { return $candidate }
  }
  throw "$ToolName not found in PATH or Windows 10/11 SDK."
}

$MakeAppx = Find-WindowsSdkTool 'makeappx.exe'
$MsixFileName = "ENJOYTRUCKERS_${CleanVer}_x64.msix"
$MsixOutPath = Join-Path $OutputDir $MsixFileName
if (Test-Path $MsixOutPath) {
  Remove-Item -Force $MsixOutPath
}

& $MakeAppx pack /o /d $StageDir /p $MsixOutPath
if ($LASTEXITCODE -ne 0) {
  throw "makeappx.exe failed with exit code $LASTEXITCODE"
}

if ($SelfSignTest) {
  $SignTool = Find-WindowsSdkTool 'signtool.exe'
  $Cert = New-SelfSignedCertificate -Type Custom -Subject $Publisher `
    -KeyUsage DigitalSignature -FriendlyName 'ENJOYTRUCKERS Local Test' `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
  $PfxPath = Join-Path $OutputDir 'selfsign-test.pfx'
  $PfxPass = ConvertTo-SecureString -String 'enjoytruckers-local-test' -Force -AsPlainText
  Export-PfxCertificate -Cert $Cert -FilePath $PfxPath -Password $PfxPass | Out-Null
  & $SignTool sign /fd SHA256 /f $PfxPath /p 'enjoytruckers-local-test' $MsixOutPath
  if ($LASTEXITCODE -ne 0) {
    throw "signtool.exe failed with exit code $LASTEXITCODE"
  }
  Remove-Item -Force $PfxPath -ErrorAction SilentlyContinue
  Write-Host "Self-signed MSIX created for local sideload testing: $MsixOutPath"
} else {
  Write-Host "Unsigned MSIX package created for Microsoft Store submission: $MsixOutPath"
}
