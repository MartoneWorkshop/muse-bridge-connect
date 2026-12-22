# Instalador oficial de una linea de la Terminal INAGATE para Windows (estilo agy)
# Uso: irm https://inagate.martoneworkshop.com/install.ps1 | iex

$ErrorActionPreference = 'Stop'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignorar si el runtime ya usa TLS 1.2+ por defecto
}

$BaseUrl = if ($env:INAGATE_BASE_URL) { $env:INAGATE_BASE_URL.TrimEnd('/') } else { 'https://inagate.martoneworkshop.com' }
$InstallDir = if ($env:INAGATE_INSTALL_DIR) { $env:INAGATE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'inagate' }
$BinDir = if ($env:INAGATE_BIN_DIR) { $env:INAGATE_BIN_DIR } else { Join-Path $InstallDir 'bin' }
$NodeVersion = if ($env:INAGATE_NODE_VERSION) { $env:INAGATE_NODE_VERSION } else { 'v22.14.0' }
$SkipPath = ($env:INAGATE_SKIP_PATH -eq '1')

function Test-NodeSupported([string]$NodeExe) {
  if (-not $NodeExe -or -not (Test-Path $NodeExe)) { return $false }
  try {
    $verOut = & $NodeExe -e "process.stdout.write(String(process.versions.node.split('.')[0]))" 2>$null
    return ([int]$verOut -ge 18)
  } catch {
    return $false
  }
}

function Get-WindowsArch {
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    if ($arch -eq 'arm64') { return 'arm64' }
  } catch { }
  if ($env:PROCESSOR_ARCHITECTURE -match 'ARM64') { return 'arm64' }
  return 'x64'
}

function Resolve-NodeExe([string]$WorkDir) {
  $sysNode = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if ($sysNode -and (Test-NodeSupported $sysNode)) {
    return $sysNode
  }

  $localNode = Join-Path (Join-Path (Join-Path $InstallDir 'runtime') 'node') 'node.exe'
  if (Test-NodeSupported $localNode) {
    return $localNode
  }

  $arch = Get-WindowsArch
  Write-Host "-> Node.js >= 18 no encontrado; descargando runtime privado ($NodeVersion win-$arch)..." -ForegroundColor Yellow
  $nodeZipName = "node-$NodeVersion-win-$arch.zip"
  $nodeUrl = "https://nodejs.org/dist/$NodeVersion/$nodeZipName"
  $nodeZipPath = Join-Path $WorkDir $nodeZipName
  Invoke-WebRequest -Uri $nodeUrl -OutFile $nodeZipPath -UseBasicParsing

  $nodeExtractTmp = Join-Path $WorkDir 'node-extract'
  Expand-Archive -Path $nodeZipPath -DestinationPath $nodeExtractTmp -Force
  $extractedRoot = Get-ChildItem -Path $nodeExtractTmp -Directory | Select-Object -First 1
  if (-not $extractedRoot) { throw "No se encontro carpeta extraida de Node.js" }

  $rtParent = Join-Path $InstallDir 'runtime'
  $rtTarget = Join-Path $rtParent 'node'
  New-Item -ItemType Directory -Path $rtParent -Force | Out-Null
  if (Test-Path $rtTarget) { Remove-Item -Path $rtTarget -Recurse -Force }
  Move-Item -Path $extractedRoot.FullName -Destination $rtTarget -Force

  if (-not (Test-NodeSupported $localNode)) {
    throw "No se pudo verificar node.exe en $localNode"
  }
  return $localNode
}

$WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("inagate-inst-" + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null

try {
  Write-Host "==> Instalando Terminal INAGATE desde $BaseUrl..." -ForegroundColor Cyan
  $NodeExe = Resolve-NodeExe $WorkDir

  $manifest = Invoke-RestMethod -Uri "$BaseUrl/releases/latest.json" -UseBasicParsing
  if (-not $manifest.zip_url -or -not $manifest.zip_sha256 -or -not $manifest.version) {
    throw "Manifiesto /releases/latest.json invalido."
  }

  $ZipUrl = if ($manifest.zip_url -match '^https?://') { $manifest.zip_url } else { "$BaseUrl$($manifest.zip_url)" }
  $ZipFile = Join-Path $WorkDir 'inagate-latest.zip'

  Write-Host "-> Descargando INAGATE v$($manifest.version)..."
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipFile -UseBasicParsing

  Write-Host "-> Verificando integridad SHA-256..."
  $actualHash = (Get-FileHash -Path $ZipFile -Algorithm SHA256).Hash.ToLowerInvariant()
  $expectedHash = ([string]$manifest.zip_sha256).ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 no coincide: esperado=$expectedHash obtenido=$actualHash"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null

  $AppTmp = Join-Path $InstallDir ("app-tmp-" + [System.Guid]::NewGuid().ToString('N').Substring(0, 6))
  $AppDir = Join-Path $InstallDir 'app'
  Expand-Archive -Path $ZipFile -DestinationPath $AppTmp -Force

  $entryJs = Join-Path (Join-Path $AppTmp 'bin') 'inagate.mjs'
  if (-not (Test-Path $entryJs)) {
    throw "El paquete extraido no contiene bin\inagate.mjs"
  }

  if (Test-Path $AppDir) { Remove-Item -Path $AppDir -Recurse -Force }
  Move-Item -Path $AppTmp -Destination $AppDir -Force

  $metaObj = [ordered]@{
    version = [string]$manifest.version
    sha256 = $expectedHash
    built_at = if ($manifest.built_at) { [string]$manifest.built_at } else { $null }
    installed_at = (Get-Date).ToUniversalTime().ToString('o')
    app_dir = $AppDir
  }
  $metaObj | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $InstallDir 'installed-release.json') -Encoding UTF8

  $FinalEntry = Join-Path (Join-Path $AppDir 'bin') 'inagate.mjs'
  $CmdPath = Join-Path $BinDir 'inagate.cmd'
  $Ps1Path = Join-Path $BinDir 'inagate.ps1'

  "@echo off`r`n`"$NodeExe`" `"$FinalEntry`" %*`r`n" | Set-Content -Path $CmdPath -Encoding Ascii -NoNewline
  "& `"$NodeExe`" `"$FinalEntry`" @args`r`nexit `$LASTEXITCODE`r`n" | Set-Content -Path $Ps1Path -Encoding UTF8 -NoNewline

  if (-not $SkipPath) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($userPath) { $parts = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' } }
    if ($parts -notcontains $BinDir) {
      $newUserPath = (@($BinDir) + $parts) -join ';'
      [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
      Write-Host "-> PATH de usuario actualizado con: $BinDir"
    }
    if (($env:Path -split ';') -notcontains $BinDir) {
      $env:Path = "$BinDir;$env:Path"
    }
  }

  $InstalledVer = (& $CmdPath --version 2>$null) -join ''
  Write-Host ""
  Write-Host "[OK] INAGATE instalado correctamente ($InstalledVer)" -ForegroundColor Green
  Write-Host "  Binario : $CmdPath"
  Write-Host "  App     : $AppDir"
  Write-Host "  Runtime : $NodeExe"
  Write-Host ""
  Write-Host "Comandos para empezar:"
  Write-Host "  inagate login    # conectar cuenta con Device Flow"
  Write-Host "  inagate          # abrir terminal INAGATE"
  Write-Host "  inagate doctor   # diagnosticar conexion local"
} finally {
  if (Test-Path $WorkDir) {
    Remove-Item -Path $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
