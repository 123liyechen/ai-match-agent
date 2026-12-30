#Requires -Version 5.1
<#
.SYNOPSIS
  ai-match-agent 用户级便携 Node/pnpm 运行时的查找、下载、校验与登记。

.DESCRIPTION
  由 setup.ps1 / start.ps1 dot-source。只在当前 PowerShell 进程内改 PATH，
  不改系统环境、不写 Program Files、不覆盖已有 Node。运行时目录只存二进制，
  QQ 绑定凭据、DSH profile、真实路由与 SQLite 台账仍由原组件保存。
#>

$script:AiMatchDefaultNodeVersion = '24.24.0'
$script:AiMatchDefaultPnpmVersion = '12.4.2'
$script:AiMatchOfficialNodeBase = 'https://nodejs.org/dist'

function Get-AiMatchLocalAppDataDir {
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { return $env:LOCALAPPDATA }
  $known = [Environment]::GetFolderPath('LocalApplicationData')
  if (-not [string]::IsNullOrWhiteSpace($known)) { return $known }
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { return (Join-Path $env:USERPROFILE 'AppData\Local') }
  throw '无法确定用户本地应用数据目录（LOCALAPPDATA）。请先设置该环境变量。'
}

function Get-AiMatchDefaultRuntimeDir {
  return (Join-Path (Get-AiMatchLocalAppDataDir) 'ai-match-agent\runtime')
}

function Get-AiMatchRuntimeLocatorFile {
  return (Join-Path (Get-AiMatchLocalAppDataDir) 'ai-match-agent\runtime-location.json')
}

function Get-AiMatchRuntimeDescriptorFile {
  param([Parameter(Mandatory = $true)][string]$RuntimeDir)
  return (Join-Path $RuntimeDir 'runtime.json')
}

function Resolve-AiMatchRuntimeDir {
  param([string]$RuntimeDir)
  if ([string]::IsNullOrWhiteSpace($RuntimeDir)) { return (Get-AiMatchDefaultRuntimeDir) }
  $expanded = [Environment]::ExpandEnvironmentVariables($RuntimeDir.Trim().Trim('"'))
  if (-not [IO.Path]::IsPathRooted($expanded)) {
    $expanded = Join-Path (Get-Location).ProviderPath $expanded
  }
  try { $full = [IO.Path]::GetFullPath($expanded) } catch { throw "无效的运行时目录：$RuntimeDir" }
  $trimmed = $full.TrimEnd([char]'\')
  $root = [IO.Path]::GetPathRoot($full).TrimEnd([char]'\')
  if ($trimmed -eq $root -or $trimmed -eq '') { throw "运行时目录不能是磁盘根目录：$RuntimeDir。请指定一个专用子文件夹。" }
  return $trimmed
}

function Read-AiMatchJsonFile {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    return ((Get-Content -Raw -Encoding UTF8 -LiteralPath $Path) | ConvertFrom-Json)
  } catch { return $null }
}

function Write-AiMatchJsonFile {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)]$Value
  )
  $parent = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $parent)) { [void](New-Item -ItemType Directory -Force -Path $parent) }
  $tmp = "$Path.tmp-$([guid]::NewGuid().ToString('N'))"
  $json = ($Value | ConvertTo-Json -Depth 8) + "`n"
  [IO.File]::WriteAllText($tmp, $json, [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Read-AiMatchRuntimeInfo {
  param([string]$RuntimeDir)
  if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    $locator = Read-AiMatchJsonFile -Path (Get-AiMatchRuntimeLocatorFile)
    if ($locator -and -not [string]::IsNullOrWhiteSpace($locator.runtimeDir)) {
      $info = Read-AiMatchJsonFile -Path (Get-AiMatchRuntimeDescriptorFile -RuntimeDir $locator.runtimeDir)
      if ($info -and ([string]$info.runtimeDir -ieq [string]$locator.runtimeDir)) { return $info }
      return $null
    }
    $lost = Read-AiMatchJsonFile -Path (Get-AiMatchRuntimeDescriptorFile -RuntimeDir (Get-AiMatchDefaultRuntimeDir))
    return $lost
  }
  return (Read-AiMatchJsonFile -Path (Get-AiMatchRuntimeDescriptorFile -RuntimeDir $RuntimeDir))
}

function Save-AiMatchRuntimeDescriptor {
  param(
    [Parameter(Mandatory = $true)][string]$RuntimeDir,
    $NodeInfo,
    $PnpmInfo
  )
  if (-not (Test-Path -LiteralPath $RuntimeDir)) { [void](New-Item -ItemType Directory -Force -Path $RuntimeDir) }
  $existing = Read-AiMatchRuntimeInfo -RuntimeDir $RuntimeDir
  $node = if ($null -ne $NodeInfo) { $NodeInfo } elseif ($existing) { $existing.node } else { $null }
  $pnpm = if ($null -ne $PnpmInfo) { $PnpmInfo } elseif ($existing) { $existing.pnpm } else { $null }
  $doc = [ordered]@{
    formatVersion = 1
    runtimeDir = $RuntimeDir
    updatedAt = [DateTime]::UtcNow.ToString('o')
    node = $node
    pnpm = $pnpm
  }
  Write-AiMatchJsonFile -Path (Get-AiMatchRuntimeDescriptorFile -RuntimeDir $RuntimeDir) -Value $doc
  Write-AiMatchJsonFile -Path (Get-AiMatchRuntimeLocatorFile) -Value ([ordered]@{ runtimeDir = $RuntimeDir; updatedAt = $doc.updatedAt })
  return $doc
}

function Test-AiMatchDshNodeVersion {
  param([string]$Version)
  if ([string]::IsNullOrWhiteSpace($Version) -or $Version -notmatch '^v?(\d+)\.(\d+)\.(\d+)') { return $false }
  $major = [int]$Matches[1]; $minor = [int]$Matches[2]; $patch = [int]$Matches[3]
  return (
    ($major -eq 24 -and ($minor -gt 22 -or ($minor -eq 22 -and $patch -ge 3))) -or
    ($major -gt 26) -or
    ($major -eq 26 -and ($minor -gt 13 -or ($minor -eq 13 -and $patch -ge 1)))
  )
}

function Get-AiMatchManagedNodeInfo {
  param([Parameter(Mandatory = $true)][string]$RuntimeDir)
  $dir = Join-Path $RuntimeDir 'node'
  $exe = Join-Path $dir 'node.exe'
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $null }
  try { $text = ((& $exe --version 2>$null | Out-String).Trim()) } catch { return $null }
  if ($text -notmatch '^v(\d+\.\d+\.\d+)$') { return $null }
  return [pscustomobject]@{
    version = $Matches[1]
    dir = $dir
    exe = $exe
    npmCmd = (Join-Path $dir 'npm.cmd')
    npxCmd = (Join-Path $dir 'npx.cmd')
  }
}

function Add-AiMatchPathEntries {
  param([string[]]$Dirs)
  $existing = @(([string]$env:PATH -split ';') | Where-Object { $_ -ne '' })
  $prefix = @()
  foreach ($dir in $Dirs) {
    if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
    $dup = $false
    foreach ($item in @($prefix + $existing)) { if ($item.TrimEnd([char]'\') -ieq $dir.TrimEnd([char]'\')) { $dup = $true; break } }
    if (-not $dup) { $prefix += $dir }
  }
  if ($prefix.Count -gt 0) { $env:PATH = (($prefix -join ';') + ';' + ($existing -join ';')) }
}

function Enable-AiMatchRuntime {
  param($Info)
  if (-not $Info) { return $false }
  $dirs = @()
  if ($Info.node -and $Info.node.dir -and (Test-Path -LiteralPath (Join-Path $Info.node.dir 'node.exe') -PathType Leaf)) { $dirs += [string]$Info.node.dir }
  if ($Info.pnpm -and $Info.pnpm.dir -and (Test-Path -LiteralPath (Join-Path $Info.pnpm.dir 'pnpm.cmd') -PathType Leaf)) { $dirs += [string]$Info.pnpm.dir }
  if ($dirs.Count -eq 0) { return $false }
  Add-AiMatchPathEntries -Dirs $dirs
  return $true
}

function Install-AiMatchPortableNode {
  param(
    [Parameter(Mandatory = $true)][string]$RuntimeDir,
    [string]$Version = $script:AiMatchDefaultNodeVersion,
    [string]$BaseUrl = $script:AiMatchOfficialNodeBase
  )
  $Version = $Version.Trim().TrimStart('v')
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "无效的 Node 版本：$Version（示例：24.24.0）" }
  if (-not (Test-AiMatchDshNodeVersion -Version $Version)) { throw "Node $Version 不满足 DSH engines（^24.22.3 || >=26.13.1）或项目要求 >=24，请指定合适的版本。" }
  if (-not [Environment]::Is64BitOperatingSystem) { throw '自动安装仅支持 64 位 Windows。' }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
  $stem = "node-v$Version-win-$arch"
  $dest = Join-Path $RuntimeDir 'node'
  $existing = Get-AiMatchManagedNodeInfo -RuntimeDir $RuntimeDir
  if ($existing -and $existing.version -eq $Version) { return $existing }
  if (Test-Path -LiteralPath $dest) {
    $isFile = Test-Path -LiteralPath $dest -PathType Leaf
    if ($isFile) { throw "运行时目录下的 node 路径是文件而不是托管运行时：$dest" }
    if (-not (Test-Path -LiteralPath (Join-Path $dest '.ai-match-managed-node'))) {
      if ($existing) { throw "托管 Node 目录的版本为 $($existing.version)，期望 $Version，但缺少本脚本的管理标记，拒绝覆盖：$dest。请改用其他 -RuntimeDir。" }
      throw "目标目录已存在且不是本脚本管理的 Node 运行时：$dest。为避免覆盖用户文件，请换一个 -RuntimeDir。"
    }
  }
  try { if (-not (Test-Path -LiteralPath $RuntimeDir)) { [void](New-Item -ItemType Directory -Force -Path $RuntimeDir -ErrorAction Stop) } }
  catch { throw "无法创建运行时目录 $RuntimeDir：$($_.Exception.Message)。请选择当前用户可写的本地文件夹。" }
  $base = $BaseUrl.TrimEnd('/')
  $zipUrl = "$base/v$Version/$stem.zip"
  $sumsUrl = "$base/v$Version/SHASUMS256.txt"
  $tmp = Join-Path $RuntimeDir ('.node-install-' + [guid]::NewGuid().ToString('N'))
  $oldProgress = $ProgressPreference
  try {
    [void](New-Item -ItemType Directory -Force -Path $tmp -ErrorAction Stop)
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    $ProgressPreference = 'SilentlyContinue'
    $zip = Join-Path $tmp "$stem.zip"
    $sums = Join-Path $tmp 'SHASUMS256.txt'
    try { Invoke-WebRequest -Uri $sumsUrl -OutFile $sums -UseBasicParsing -TimeoutSec 60 -ErrorAction Stop }
    catch { throw "下载 Node 校验文件失败（$sumsUrl）：$($_.Exception.Message)。请检查网络/代理。" }
    try { Invoke-WebRequest -Uri $zipUrl -OutFile $zip -UseBasicParsing -TimeoutSec 300 -ErrorAction Stop }
    catch { throw "下载 Node 压缩包失败（$zipUrl）：$($_.Exception.Message)。请检查网络/代理。" }
    $expected = $null
    foreach ($line in (Get-Content -Encoding ASCII -LiteralPath $sums)) {
      if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$' -and $Matches[2] -eq "$stem.zip") { $expected = $Matches[1].ToLowerInvariant(); break }
    }
    if (-not $expected) { throw "官方 SHASUMS256.txt 中找不到 $stem.zip 的 SHA-256。" }
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { throw "Node 压缩包 SHA-256 校验失败（期望 $expected，实际 $actual），已放弃安装。" }
    $extract = Join-Path $tmp 'extract'
    try { Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force -ErrorAction Stop } catch { throw "解压 Node 压缩包失败：$($_.Exception.Message)" }
    $source = Join-Path $extract $stem
    $testExe = Join-Path $source 'node.exe'
    if (-not (Test-Path -LiteralPath $testExe -PathType Leaf)) { throw "解压后的 Node 内容不完整：缺少 $testExe" }
    $reported = ((& $testExe --version 2>$null | Out-String).Trim())
    if ($reported -ne "v$Version") { throw "解压后的 Node 版本不符：期望 v$Version，实际 $reported" }
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction Stop }
    Move-Item -LiteralPath $source -Destination $dest -ErrorAction Stop
    [IO.File]::WriteAllText((Join-Path $dest '.ai-match-managed-node'), "node v$Version from $zipUrl`n", [Text.UTF8Encoding]::new($false))
    $installed = Get-AiMatchManagedNodeInfo -RuntimeDir $RuntimeDir
    if (-not $installed -or $installed.version -ne $Version) { throw 'Node 安装后校验失败。' }
    return $installed
  } finally {
    $ProgressPreference = $oldProgress
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

function Install-AiMatchPortablePnpm {
  param(
    [Parameter(Mandatory = $true)][string]$RuntimeDir,
    [string]$Version = $script:AiMatchDefaultPnpmVersion,
    [Parameter(Mandatory = $true)]$NodeInfo
  )
  $Version = $Version.Trim().TrimStart('v')
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "无效的 pnpm 版本：$Version（示例：12.4.2）" }
  $dest = Join-Path $RuntimeDir 'pnpm'
  $cmd = Join-Path $dest 'pnpm.cmd'
  if (Test-Path -LiteralPath $cmd -PathType Leaf) {
    $existingOut = ''
    try { $existingOut = ((& $cmd --version 2>$null | Out-String).Trim()) } catch { }
    if ($existingOut -eq $Version) { return [pscustomobject]@{ version = $Version; dir = $dest; cmd = $cmd } }
    if (-not (Test-Path -LiteralPath (Join-Path $dest '.ai-match-managed-pnpm'))) { throw "目标目录已存在且不是本脚本管理的 pnpm 运行时：$dest。为避免覆盖用户文件，请换一个 -RuntimeDir。" }
  }
  if (-not (Test-Path -LiteralPath $RuntimeDir)) { [void](New-Item -ItemType Directory -Force -Path $RuntimeDir) }
  $npm = if ($NodeInfo -and $NodeInfo.npmCmd -and (Test-Path -LiteralPath $NodeInfo.npmCmd -PathType Leaf)) { [string]$NodeInfo.npmCmd } else { $null }
  if (-not $npm) {
    $foundNpm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($foundNpm) { $npm = $foundNpm.Source }
  }
  if (-not $npm) { throw '缺少 npm.cmd，无法自动安装 pnpm。请先安装 Node.js（含 npm）。' }
  if ($NodeInfo -and $NodeInfo.dir) { Add-AiMatchPathEntries -Dirs @([string]$NodeInfo.dir) }
  $tmp = Join-Path $RuntimeDir ('.pnpm-install-' + [guid]::NewGuid().ToString('N'))
  $cache = Join-Path $RuntimeDir '.npm-cache'
  $oldProgress = $ProgressPreference
  try {
    [void](New-Item -ItemType Directory -Force -Path $tmp -ErrorAction Stop)
    $ProgressPreference = 'SilentlyContinue'
    $oldErrorAction = $ErrorActionPreference
    try {
      # Windows PowerShell 5.1 会把原生命令写到 stderr 的 npm notice 当终止错误；这里只看退出码。
      $ErrorActionPreference = 'Continue'
      & $npm install --global --prefix $tmp "pnpm@$Version" --cache $cache --no-fund --no-audit --loglevel=error 2>&1 | ForEach-Object { Write-Host "    $_" }
      $npmExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $oldErrorAction
    }
    if ($npmExit -ne 0) { throw "npm 安装 pnpm@$Version 失败（退出码 $npmExit）。请检查网络/代理或换一个可写目录。" }
    $shim = Join-Path $tmp 'pnpm.cmd'
    if (-not (Test-Path -LiteralPath $shim -PathType Leaf)) {
      $found = @(Get-ChildItem -LiteralPath $tmp -Recurse -Force -File -Filter 'pnpm.cmd' -ErrorAction SilentlyContinue | Select-Object -First 1)
      if ($found.Count -lt 1) { throw 'npm 安装结束，但没有生成 pnpm.cmd。' }
      $shim = $found[0].FullName
    }
    $reported = ((& $shim --version 2>&1 | Out-String).Trim())
    if ($LASTEXITCODE -ne 0 -or $reported -ne $Version) { throw "pnpm 安装后校验失败：期望 $Version，实际 $reported（退出码 $LASTEXITCODE）。" }
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction Stop }
    Move-Item -LiteralPath $tmp -Destination $dest -ErrorAction Stop
    [IO.File]::WriteAllText((Join-Path $dest '.ai-match-managed-pnpm'), "pnpm $Version installed with npm`n", [Text.UTF8Encoding]::new($false))
    $finalCmd = Join-Path $dest 'pnpm.cmd'
    $finalOut = ((& $finalCmd --version 2>&1 | Out-String).Trim())
    if ($LASTEXITCODE -ne 0 -or $finalOut -ne $Version) { throw "pnpm 移动后校验失败：$finalOut（退出码 $LASTEXITCODE）。" }
    return [pscustomobject]@{ version = $Version; dir = $dest; cmd = $finalCmd }
  } finally {
    $ProgressPreference = $oldProgress
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
