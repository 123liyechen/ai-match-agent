#Requires -Version 5.1
<#
.SYNOPSIS
  辅导员工作流智能体（ai-match-agent）一键部署脚本。

.DESCRIPTION
  在一台干净的 Windows 10/11 电脑上准备一个专属 DSH profile：
    1) 检查 Node / pnpm / 网络与 DSH CLI；
    2) 从官方 web 模板创建专属 profile（默认 counselor，不启动）；
    3) 安装官方 QQ 通道 @tencent-connect/dsh-qqbot、官方 REST SDK @tencent-connect/qqbot-nodejs；
    4) 以本地目录方式安装本项目插件 @counselor/notification-workflow；
    5) 安装本仓库附带的专属 Agent preset（deploy/counselor-preset），
       把「辅导员工作流智能体」设为该 profile 的默认 Agent 预设。

  脚本只做「部署准备」，不会：
    - 自动扫码绑定 QQ、自动填 AppSecret、自动同意群权限、自动发送任何 QQ 消息；
    - 修改 DSH 安装目录或 app.asar、修改官方插件代码；
    - 读取/上传真实学生资料，或把密钥写入仓库。

  重复运行是幂等的：已存在且完好的 profile 不会被重建，已安装的依赖不会被重复安装。
  旧 profile 若仅本项目本地依赖的目录链接缺失或仍指向旧仓库，会先备份，
  再修复为当前仓库并保留原有 QQ 绑定与配置。

.PARAMETER Profile
  专属 profile 名（默认 counselor）。

.PARAMETER DshVersion / QqbotVersion / SdkVersion
  各依赖的固定版本。换版本请在交付报告里记录原因并重新验证。

.PARAMETER Registry
  可选：npm 源（例如 https://registry.npmmirror.com）。

.PARAMETER DryRun
  只打印将要执行的命令，不真正执行。

.PARAMETER AutoInstall
  缺少兼容的 Node/npx 或 pnpm 时，自动下载官方便携 Node（校验 SHA-256）
  并在用户级目录安装 pnpm；不改系统全局 Node、不需要管理员权限。需要网络。

.PARAMETER RuntimeDir
  便携 Node/pnpm 的安装根目录，只能与 -AutoInstall 一起用于安装；默认
  %LOCALAPPDATA%\ai-match-agent\runtime。支持含空格的绝对路径。

.PARAMETER NodeVersion / PnpmVersion
  自动安装使用的版本；默认 Node 24.24.0（满足 DSH engines）与 pnpm 12.4.2。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -DryRun
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -AutoInstall -RuntimeDir 'D:\ai-match-agent-runtime'
#>
[CmdletBinding()]
param(
  [string]$Profile = 'counselor',
  [string]$DshVersion = '0.3.0-rc.4',
  [string]$QqbotVersion = '0.5.6',
  [string]$SdkVersion = '1.1.0',
  [string]$Registry = '',
  [switch]$AutoInstall,
  [string]$RuntimeDir = '',
  [string]$NodeVersion = '24.24.0',
  [string]$PnpmVersion = '12.4.2',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# ---- 仓库根目录（本脚本位于 <repo>\scripts 下）----
$RepoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime.ps1')
. (Join-Path $PSScriptRoot 'profile.ps1')

if ($RuntimeDir -and -not $AutoInstall) { throw '-RuntimeDir 仅用于 -AutoInstall 时指定便携 Node/pnpm 的安装根目录；已有目录请在 start.ps1 中使用 -RuntimeDir。' }
$RuntimeRoot = Resolve-AiMatchRuntimeDir -RuntimeDir $RuntimeDir
if ($RuntimeDir) {
  $savedRuntime = Read-AiMatchRuntimeInfo -RuntimeDir $RuntimeRoot
} else {
  $savedRuntime = Read-AiMatchRuntimeInfo
  if ($savedRuntime -and $savedRuntime.runtimeDir) { $RuntimeRoot = [string]$savedRuntime.runtimeDir }
}
if ($savedRuntime) {
  if (Enable-AiMatchRuntime -Info $savedRuntime) { Write-Host "    发现已登记的便携运行时：$RuntimeRoot" }
}

function Write-Step { param([string]$Text) Write-Host ""; Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Text) Write-Host "    [OK] $Text" -ForegroundColor Green }
function Write-Info { param([string]$Text) Write-Host "    $Text" }

function Invoke-Dsh {
  param(
    [Parameter(Mandatory = $true)][string[]]$DshArgs,
    [switch]$Silent
  )
  $fullArgs = @('--yes', "@deepseek-ai/dsh@$DshVersion") + $DshArgs
  if ($DryRun) {
    Write-Host "  [dry-run] $script:NpxCmd $($fullArgs -join ' ')"
    return
  }
  if ($Silent) {
    & $script:NpxCmd @fullArgs | Out-Null
  } else {
    & $script:NpxCmd @fullArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "dsh 命令失败（退出码 $LASTEXITCODE）：$script:NpxCmd $($fullArgs -join ' ')"
  }
}

# ================= 1. 预检 =================
Write-Step "1/5 预检环境"

# ---- 解析 npx（兼容 Windows PowerShell 5.1 与 PowerShell 7）----
$script:NpxCmd = $null
foreach ($candidate in @('npx.cmd', 'npx')) {
  $c = Get-Command $candidate -ErrorAction SilentlyContinue
  if ($c) { $script:NpxCmd = $c.Source; break }
}

$node = Get-Command node -ErrorAction SilentlyContinue
$nodeRaw = if ($node) { ((& $node.Source --version 2>&1 | Out-String).Trim()) } else { '' }
$satisfiesDsh = [bool]($nodeRaw -match '^v?\d+\.\d+\.\d+' -and (Test-AiMatchDshNodeVersion -Version $nodeRaw))
$plannedNode = $false
$installedNodeNow = $false

# 自动模式：缺少 Node/npx，或系统 Node 不满足 DSH engines 时，使用用户级便携运行时。
if ($AutoInstall -and (-not $node -or -not $script:NpxCmd -or -not $satisfiesDsh)) {
  if ($DryRun) {
    Write-Info "[dry-run] 缺少兼容的 Node/npx；将下载官方便携 Node v$NodeVersion（SHA-256 校验）到 $RuntimeRoot\node"
    $script:NpxCmd = Join-Path $RuntimeRoot 'node\npx.cmd'
    $nodeRaw = "v$NodeVersion（计划中的托管版本）"
    $satisfiesDsh = $true
    $plannedNode = $true
  } else {
    Write-Info "当前 Node/npx 缺失或版本不兼容；自动安装官方便携 Node v$NodeVersion 到 $RuntimeRoot\node ……"
    $installedNode = Install-AiMatchPortableNode -RuntimeDir $RuntimeRoot -Version $NodeVersion
    $savedRuntime = Save-AiMatchRuntimeDescriptor -RuntimeDir $RuntimeRoot -NodeInfo $installedNode -PnpmInfo $null
    [void](Enable-AiMatchRuntime -Info $savedRuntime)
    $node = Get-Command node -ErrorAction SilentlyContinue
    $script:NpxCmd = $null
    foreach ($candidate in @('npx.cmd', 'npx')) {
      $c = Get-Command $candidate -ErrorAction SilentlyContinue
      if ($c) { $script:NpxCmd = $c.Source; break }
    }
    if (-not $node -or -not $script:NpxCmd) { throw "便携 Node 已安装到 $RuntimeRoot\node，但没有找到 node/npx，请检查目录权限与 PATH 拼接。" }
    $nodeRaw = ((& $node.Source --version 2>&1 | Out-String).Trim())
    $satisfiesDsh = Test-AiMatchDshNodeVersion -Version $nodeRaw
    if (-not $satisfiesDsh) { throw "便携 Node 安装后版本仍不兼容：$nodeRaw" }
    $installedNodeNow = $true
    Write-Ok "Node $nodeRaw 已自动安装到 $($installedNode.dir)"
  }
}

if (-not $plannedNode) {
  if (-not $script:NpxCmd) {
    throw "未找到 npx。请先安装 Node.js（含 npm）：https://nodejs.org/ ，并把 node、npm 加入 PATH；或加 -AutoInstall 自动下载到用户级目录。"
  }
  if (-not $node) {
    throw "未找到 node。请先安装 Node.js（含 npm）；或加 -AutoInstall 自动下载到用户级目录。"
  }
  if ($nodeRaw -notmatch '^v?(\d+)\.(\d+)\.(\d+)') { throw "无法解析 node 版本：$nodeRaw" }
  $nMajor = [int]$Matches[1]; $nMinor = [int]$Matches[2]; $nPatch = [int]$Matches[3]
  if ($nMajor -lt 24) {
    throw "本项目要求 Node >= 24（使用内置 node:sqlite）。当前为 $nodeRaw，请升级 Node.js，或用 -AutoInstall 安装受管便携运行时。"
  }
  if ($satisfiesDsh) {
    Write-Ok "Node $nodeRaw 满足 DSH engines（^24.22.3 || >=26.13.1）"
  } else {
    Write-Warning "Node $nodeRaw 不满足 DSH 0.3.0-rc.4 的 engines（^24.22.3 || >=26.13.1），npm 可能打印 engines 警告；建议改用 24.22.3 及以上的 24.x，或升级到 26.13.1 及以上。本次仍尝试继续；建议加 -AutoInstall 自动安装兼容的便携 Node。"
  }
} elseif (-not $installedNodeNow -and -not $DryRun) {
  Write-Ok "Node $nodeRaw 满足 DSH engines（^24.22.3 || >=26.13.1）"
}

# pnpm：dsh plugin 内部转发到 pnpm。
$pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $pnpm) { $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue }
$plannedPnpm = $false
$installedPnpm = $null
if (-not $pnpm) {
  if ($AutoInstall) {
    $plannedPnpmPath = Join-Path (Join-Path $RuntimeRoot 'pnpm') 'pnpm.cmd'
    if ($DryRun) {
      Write-Info "[dry-run] 未找到 pnpm；将用 npm 安装 pnpm@$PnpmVersion 到 $RuntimeRoot\pnpm"
      $plannedPnpm = $true
    } else {
      Write-Info "未找到 pnpm；自动安装 pnpm@$PnpmVersion 到 $RuntimeRoot\pnpm ……"
      $npmForInstall = $null
      if ($node) {
        $siblingNpm = Join-Path (Split-Path -Parent $node.Source) 'npm.cmd'
        if (Test-Path -LiteralPath $siblingNpm -PathType Leaf) { $npmForInstall = $siblingNpm }
      }
      if (-not $npmForInstall) {
        $foundNpm = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if ($foundNpm) { $npmForInstall = $foundNpm.Source }
      }
      $nodeInfoForPnpm = [pscustomobject]@{ dir = (Split-Path -Parent $node.Source); npmCmd = $npmForInstall }
      $installedPnpm = Install-AiMatchPortablePnpm -RuntimeDir $RuntimeRoot -Version $PnpmVersion -NodeInfo $nodeInfoForPnpm
      $savedRuntime = Save-AiMatchRuntimeDescriptor -RuntimeDir $RuntimeRoot -NodeInfo $null -PnpmInfo $installedPnpm
      [void](Enable-AiMatchRuntime -Info $savedRuntime)
      $pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
      if (-not $pnpm) { throw "便携 pnpm 已安装到 $($installedPnpm.dir)，但没有找到 pnpm.cmd。" }
      Write-Ok "pnpm $($installedPnpm.version) 已自动安装到 $($installedPnpm.dir)"
    }
  } else {
    throw "未找到 pnpm。dsh plugin 依赖 pnpm，请先安装：npm install -g pnpm（或 corepack enable && corepack prepare pnpm@latest --activate）；或加 -AutoInstall 自动安装到用户级目录。"
  }
}
if ($plannedPnpm) { Write-Info "[dry-run] 将使用便携 pnpm：$plannedPnpmPath" }
elseif (-not $installedPnpm) { Write-Ok "pnpm 可用：$($pnpm.Source)" }

$npmForRegistry = Get-Command npm.cmd -ErrorAction SilentlyContinue
if ($npmForRegistry) {
  $npmRegistry = (& $npmForRegistry.Source config get registry 2>&1 | Out-String).Trim()
  Write-Info "npm 源：$npmRegistry"
} elseif ($DryRun) {
  Write-Info "npm 源：将在 Node 自动安装后读取（dry-run 跳过）"
}

# ================= 2. 校验 DSH CLI =================
Write-Step "2/5 校验 DSH CLI（首次运行 npx 会下载 DSH 及其依赖，可能耗时数分钟，请耐心等待）"
if ($DryRun) {
  Write-Host "  [dry-run] $script:NpxCmd --yes @deepseek-ai/dsh@$DshVersion --version"
} else {
  & $script:NpxCmd --yes "@deepseek-ai/dsh@$DshVersion" --version
  if ($LASTEXITCODE -ne 0) {
    throw "无法通过 npx 获取 DSH CLI。请检查网络 / npm 源 / Node 版本；可尝试 'npm config set registry https://registry.npmmirror.com' 后重试。"
  }
}

# ================= 3. 创建/确认专属 profile =================
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$ProfileDir = Join-Path $DshHome "profiles\$Profile"

Write-Step "3/5 准备专属 profile '$Profile'（目录：$ProfileDir）"
$ProfileManifestPath = Join-Path $ProfileDir 'package.json'
$profileManifestEntryExists = [IO.Directory]::Exists($ProfileManifestPath) -or [IO.File]::Exists($ProfileManifestPath)
if ($profileManifestEntryExists) {
  $profileInspection = Get-AiMatchProfileInspection -ProfileDir $ProfileDir -RepoRoot $RepoRoot
  if ($profileInspection.Status -eq 'Healthy') {
    Write-Ok "profile 已存在且本地组件完好，复用（保留现有配置与 QQ 绑定）"
  } elseif ($profileInspection.Status -eq 'Incomplete') {
    Write-Info "profile 已存在，但上次安装未完成；将保留现有配置并补齐缺少的组件（不重建 profile）："
    foreach ($reason in $profileInspection.IncompleteReasons) { Write-Info "  - $reason" }
  } elseif ($profileInspection.Status -eq 'Repair') {
    Write-Info "检测到已有 profile 的本项目本地链接/登记需要修复；不会重建 profile，不会改动 QQ 绑定："
    foreach ($reason in $profileInspection.RepairReasons) { Write-Info "  - $reason" }
    if ($DryRun) {
      Write-Host "  [dry-run] 将先备份到 $DshHome\backups\ai-match-agent\ 下，再把本地 link 修复为当前仓库 $($profileInspection.RepoRoot)。"
    } else {
      $repairResult = Repair-AiMatchProfile -Inspection $profileInspection -DshHome $DshHome -Profile $Profile
      Write-Ok "修复前已备份原 profile 配置到：$($repairResult.BackupDir)"
      Write-Ok "已修复本地依赖链接为当前仓库，并保留 cordis.patch.yml / QQ 绑定与其他配置"
    }
  } else {
    Write-Host "    [无法自动修复] 已有 profile '$Profile' 的 package.json 或本地链接状态无法安全判断：" -ForegroundColor Red
    foreach ($reason in $profileInspection.Errors) { Write-Info "  - $reason" }
    if ($DryRun) {
      throw "profile '$Profile' 无法安全自动修复；-DryRun 未备份、未修改任何文件。请先阅读 README.md 第 3.0 节「重新部署失败（旧/损坏 profile）」。"
    }
    $backupSummary = ''
    try {
      $brokenBackupDir = Backup-AiMatchProfile -ProfileDir $ProfileDir -DshHome $DshHome -Profile $Profile
      $backupSummary = "原 profile 未修改；已备份现场到：$brokenBackupDir"
    } catch {
      $backupSummary = "原 profile 未修改；自动备份失败：$($_.Exception.Message)"
    }
    throw "profile '$Profile' 无法安全自动修复。$backupSummary 请先不要删除或重建它；按 README.md 第 3.0 节「重新部署失败（旧/损坏 profile）」判断是否有真实 QQ 绑定，再选择恢复方式。"
  }
} else {
  Write-Info "从官方 web 模板创建 profile（只初始化、不启动）……"
  Invoke-Dsh -DshArgs @('--dump-config', '--profile', $Profile, '--from-default-profile', 'web') -Silent
  if ($DryRun) {
    Write-Info "（仅预览，未实际创建 profile）"
  } else {
    Write-Ok "已创建 profile"
  }
}

# ================= 4. 安装依赖 =================
Write-Step "4/5 安装依赖（QQ 通道 / SDK / 本项目插件 / 专属 preset）"

function Add-ProfilePackage {
  param([string]$Label, [string]$Spec)
  Write-Info "安装 $Label ：$Spec"
  $addArgs = @('plugin', '--profile', $Profile, 'add', $Spec)
  if ($Registry) { $addArgs += @("--registry=$Registry") }
  Invoke-Dsh -DshArgs $addArgs
}

Add-ProfilePackage -Label '官方 QQ 机器人通道' -Spec "@tencent-connect/dsh-qqbot@$QqbotVersion"
Add-ProfilePackage -Label '官方 QQ REST SDK（普通依赖，非 bundle；下面的 warning 属预期）' -Spec "@tencent-connect/qqbot-nodejs@$SdkVersion"

$RepoPathFwd = $RepoRoot.Replace('\', '/')
$PresetPathFwd = (Join-Path $RepoRoot 'deploy\counselor-preset').Replace('\', '/')
Add-ProfilePackage -Label '本项目插件（本地目录，link 安装）' -Spec $RepoPathFwd
Add-ProfilePackage -Label '专属 Agent preset（本地目录，link 安装）' -Spec $PresetPathFwd

if (-not $DryRun) {
  $deploymentCheck = Get-AiMatchProfileInspection -ProfileDir $ProfileDir -RepoRoot $RepoRoot
  if ($deploymentCheck.Status -ne 'Healthy') {
    $remaining = (@($deploymentCheck.Errors) + @($deploymentCheck.RepairReasons) + @($deploymentCheck.IncompleteReasons)) -join '；'
    throw "部署后自检未通过（profile '$Profile'）：$remaining"
  }
  Write-Ok "部署后自检通过：项目插件与专属 preset 均可从当前仓库解析"
}

# ================= 5. 完成与手动步骤 =================
Write-Step "5/5 部署准备完成"
Write-Host ""
Write-Host "以下步骤必须由你本人完成，本脚本不会代做：" -ForegroundColor Yellow
Write-Host "  1) 启动专属 profile： powershell -ExecutionPolicy Bypass -File scripts\start.ps1"
Write-Host "     （或：npx --yes @deepseek-ai/dsh@$DshVersion --profile $Profile）"
Write-Host "  2) 首次启动后按终端提示用手机 QQ 扫码绑定官方机器人（或在 Web UI「设置 → QQ 机器人」扫码）。"
Write-Host "     AppSecret / 真实 OpenID 只保存在本机 profile，绝不要贴进聊天或写入仓库。"
Write-Host "  3) 在 QQ 开放平台确认机器人已创建/启用，并把机器人拉入你授权的临时测试群。"
Write-Host "  4) 群主为机器人开启：来源群「获取群内全部消息」、目标群「允许机器人主动发言」。"
Write-Host "  5) 如需接收来源群的非 @ 通知，请在 QQ 机器人设置里关闭 requireMention，"
Write-Host "     并按 README 第 3.3 节用官方插件配置接口把群访问收紧为白名单。"
Write-Host "  6) 创建本机路由模板 config\routes.local.json（参考 config\routes.json），填入真实 group_openid；不要提交该文件。"
Write-Host "  7) 离线演示（不连 QQ、不调真实模型）： node scripts\demo.mjs"
Write-Host "  8) 运行测试： node --test --test-isolation=none --test-reporter=spec tests\*.test.mjs"
Write-Host ""
if (-not $DryRun -and (Test-Path -LiteralPath (Join-Path $RuntimeRoot 'runtime.json'))) {
  Write-Host "便携运行时目录：$RuntimeRoot" -ForegroundColor DarkGray
  Write-Host "  start.ps1 会自动读取并加入本次进程的 PATH，无需手动修改环境变量。" -ForegroundColor DarkGray
}
Write-Host "Web UI（Agent 入口）：http://127.0.0.1:3080    本机确认台：http://127.0.0.1:43110" -ForegroundColor Cyan
if ($DryRun) {
  Write-Host ""
  Write-Host "[dry-run] 未执行任何实际命令。" -ForegroundColor Yellow
}
