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

  重复运行是幂等的：已存在的 profile 不会被重建，已安装的依赖不会被重复安装。

.PARAMETER Profile
  专属 profile 名（默认 counselor）。

.PARAMETER DshVersion / QqbotVersion / SdkVersion
  各依赖的固定版本。换版本请在交付报告里记录原因并重新验证。

.PARAMETER Registry
  可选：npm 源（例如 https://registry.npmmirror.com）。

.PARAMETER DryRun
  只打印将要执行的命令，不真正执行。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [string]$Profile = 'counselor',
  [string]$DshVersion = '0.3.0-rc.4',
  [string]$QqbotVersion = '0.5.6',
  [string]$SdkVersion = '1.1.0',
  [string]$Registry = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# ---- 仓库根目录（本脚本位于 <repo>\scripts 下）----
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Write-Step { param([string]$Text) Write-Host ""; Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Ok   { param([string]$Text) Write-Host "    [OK] $Text" -ForegroundColor Green }
function Write-Info { param([string]$Text) Write-Host "    $Text" }

# ---- 解析 npx（兼容 Windows PowerShell 5.1 与 PowerShell 7）----
$script:NpxCmd = $null
foreach ($candidate in @('npx.cmd', 'npx')) {
  $c = Get-Command $candidate -ErrorAction SilentlyContinue
  if ($c) { $script:NpxCmd = $c.Source; break }
}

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

if (-not $script:NpxCmd) {
  throw "未找到 npx。请先安装 Node.js（含 npm）：https://nodejs.org/ ，并把 node、npm 加入 PATH。"
}

# Node 版本：本项目要求 >=24；DSH 0.3.0-rc.4 的 engines 为 ^24.22.3 || >=26.13.1。
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw "未找到 node。请先安装 Node.js（含 npm）。" }
$nodeRaw = (& $node.Source --version 2>&1 | Out-String).Trim()
if ($nodeRaw -notmatch '^v?(\d+)\.(\d+)\.(\d+)') { throw "无法解析 node 版本：$nodeRaw" }
$nMajor = [int]$Matches[1]; $nMinor = [int]$Matches[2]; $nPatch = [int]$Matches[3]
if ($nMajor -lt 24) {
  throw "本项目要求 Node >= 24（使用内置 node:sqlite）。当前为 $nodeRaw，请先升级 Node.js。"
}
# DSH engines: ^24.22.3 || >=26.13.1. 不能把 26.0–26.13.0 或 25.x 当作满足。
$satisfiesDsh = (
  ($nMajor -eq 24 -and ($nMinor -gt 22 -or ($nMinor -eq 22 -and $nPatch -ge 3))) -or
  ($nMajor -gt 26) -or
  ($nMajor -eq 26 -and ($nMinor -gt 13 -or ($nMinor -eq 13 -and $nPatch -ge 1)))
)
if ($satisfiesDsh) {
  Write-Ok "Node $nodeRaw 满足 DSH engines（^24.22.3 || >=26.13.1）"
} else {
  Write-Warning "Node $nodeRaw 不满足 DSH 0.3.0-rc.4 的 engines（^24.22.3 || >=26.13.1），npm 可能打印 engines 警告；建议改用 24.22.3 及以上的 24.x，或升级到 26.13.1 及以上。本脚本仍会尝试继续。"
}

# pnpm：dsh plugin 内部转发到 pnpm。
$pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $pnpm) { $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue }
if (-not $pnpm) {
  throw "未找到 pnpm。dsh plugin 依赖 pnpm，请先安装：npm install -g pnpm（或 corepack enable && corepack prepare pnpm@latest --activate）。"
}
Write-Ok "pnpm 可用：$($pnpm.Source)"

$npmRegistry = (& npm config get registry 2>&1 | Out-String).Trim()
Write-Info "npm 源：$npmRegistry"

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
if (Test-Path (Join-Path $ProfileDir 'package.json')) {
  Write-Ok "profile 已存在，跳过重建（保留现有配置与 QQ 绑定）"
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
Write-Host "Web UI（Agent 入口）：http://127.0.0.1:3080    本机确认台：http://127.0.0.1:43110" -ForegroundColor Cyan
if ($DryRun) {
  Write-Host ""
  Write-Host "[dry-run] 未执行任何实际命令。" -ForegroundColor Yellow
}
