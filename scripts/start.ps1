#Requires -Version 5.1
<#
.SYNOPSIS
  启动辅导员工作流智能体（ai-match-agent）的专属 DSH profile。

.DESCRIPTION
  用 npx 启动已由 scripts\setup.ps1 准备好的专属 profile（默认 counselor），
  启动后进入「辅导员工作流智能体」Agent 入口，并打印本机 Web UI 与确认台地址。
  本脚本不扫码、不填凭据、不发送消息；凭据绑定在首次启动时由你本人在终端/设置页完成。

.PARAMETER Profile
  profile 名（默认 counselor）。

.PARAMETER DshVersion
  DSH 版本（默认 0.3.0-rc.4）。

.PARAMETER Port
  Web UI 端口；0 表示使用 DSH web 默认端口 3080。

.PARAMETER ReviewPort
  本项目内嵌回环确认台端口（默认 43110，与 README 一致）。

.PARAMETER RuntimeDir
  可选：setup.ps1 -AutoInstall 指定的便携 Node/pnpm 根目录。省略时自动读取
  用户级登记文件；找到可用托管 Node 时仅为本次启动加入 PATH。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -Port 8080
#>
[CmdletBinding()]
param(
  [string]$Profile = 'counselor',
  [string]$DshVersion = '0.3.0-rc.4',
  [ValidateRange(0, 65535)]
  [int]$Port = 0,
  [ValidateRange(1, 65535)]
  [int]$ReviewPort = 43110,
  [string]$RuntimeDir = ''
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime.ps1')

# 自动安装的便携运行时只在本进程 PATH 生效；用户无需为后续启动手动修改环境变量。
if ($RuntimeDir) {
  $RuntimeRoot = Resolve-AiMatchRuntimeDir -RuntimeDir $RuntimeDir
  $managedRuntime = Read-AiMatchRuntimeInfo -RuntimeDir $RuntimeRoot
  if (-not $managedRuntime) {
    throw "指定的运行时目录没有已安装的托管运行时：$RuntimeRoot。请先运行 setup.ps1 -AutoInstall -RuntimeDir `"$RuntimeDir`"。"
  }
  if (-not (Enable-AiMatchRuntime -Info $managedRuntime)) {
    throw "指定的运行时目录缺少可用的 Node/pnpm 文件：$RuntimeRoot。请重新运行 setup.ps1 -AutoInstall -RuntimeDir 修复。"
  }
  Write-Host "  使用指定的便携运行时：$RuntimeRoot" -ForegroundColor DarkGray
} else {
  $managedRuntime = Read-AiMatchRuntimeInfo
  if ($managedRuntime) {
    if (Enable-AiMatchRuntime -Info $managedRuntime) {
      Write-Host "  使用已登记的便携运行时：$($managedRuntime.runtimeDir)" -ForegroundColor DarkGray
    } else {
      Write-Warning "已登记的便携运行时不可用（可能被移动或删除）：$($managedRuntime.runtimeDir)。将尝试使用系统 Node；可重新运行 setup.ps1 -AutoInstall 修复。"
    }
  } else {
    $locator = Read-AiMatchJsonFile -Path (Get-AiMatchRuntimeLocatorFile)
    if ($locator -and $locator.runtimeDir -and -not (Test-Path -LiteralPath ([string]$locator.runtimeDir))) {
      Write-Warning "已登记的便携运行时目录不存在：$($locator.runtimeDir)。将尝试使用系统 Node；可重新运行 setup.ps1 -AutoInstall 修复。"
    }
  }
}

$npx = $null
foreach ($candidate in @('npx.cmd', 'npx')) {
  $c = Get-Command $candidate -ErrorAction SilentlyContinue
  if ($c) { $npx = $c.Source; break }
}
if (-not $npx) { throw "未找到 npx。请先运行 scripts\setup.ps1，或安装 Node.js（含 npm）。" }

$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$ProfileDir = Join-Path $DshHome "profiles\$Profile"
if (-not (Test-Path (Join-Path $ProfileDir 'package.json'))) {
  Write-Warning "未找到 profile '$Profile'（$ProfileDir）。请先运行 scripts\setup.ps1。"
}

$webPort = if ($Port -gt 0) { $Port } else { 3080 }
$homeUrl = "http://127.0.0.1:$ReviewPort/"
$dshUrl = "http://127.0.0.1:$webPort"

# 只预检本机回环可能冲突的监听端口；被占用时在拉起任何子进程前明确失败。
function Test-LoopbackPortOccupied {
  param([Parameter(Mandatory = $true)][int]$CheckPort)
  $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  foreach ($listener in $listeners) {
    if ($listener.Port -eq $CheckPort) { return $true }
  }
  return $false
}

if ($webPort -eq $ReviewPort) {
  throw "Web UI 端口与确认台端口不能相同（均为 $webPort）。请为 -Port 或 -ReviewPort 换一个端口。"
}
if (Test-LoopbackPortOccupied -CheckPort $webPort) {
  throw "DSH Web UI 端口 $webPort 已被占用；未启动新实例。请关闭占用程序，或用 -Port 指定另一个空闲端口（例如 -Port 3081）。"
}
if (Test-LoopbackPortOccupied -CheckPort $ReviewPort) {
  throw "确认台端口 $ReviewPort 已被占用（可能是已有 DSH/确认台实例）；未启动新实例，也不会打开其他实例的页面。请保留已有实例，或用 -ReviewPort 指定另一个空闲端口（例如 -ReviewPort 43111）。"
}

Write-Host "启动「辅导员工作流智能体」专属 profile：$Profile" -ForegroundColor Cyan
Write-Host "  品牌首页（AI Match Agent）：$homeUrl" -ForegroundColor Green
Write-Host "  Agent 对话（DSH Web UI）：$dshUrl" -ForegroundColor Green
Write-Host "  离线演示（在仓库根目录运行，不连 QQ、不调真实模型）： node scripts\demo.mjs"
Write-Host "  按 Ctrl+C 停止。"
Write-Host ""

# 让由 npx 启动的插件/适配器始终读取本次 profile，而不是继承外部桌面会话或退回 desktop；
# 同时真正把端口与首页链接传入插件（插件优先读 config.reviewPort/dshUrl，否则读这两个环境变量）。
# 每次启动生成随机实例标识，watcher 只认自己启动的确认台，不能把其他实例的 /health 当就绪。
$env:DSH_PROFILE = $Profile
$env:DSH_PROFILE_DIR = $ProfileDir
if ($env:DSH_HOME) { $env:DSH_HOME = $DshHome }
$instanceId = [guid]::NewGuid().ToString('N')
$env:COUNSELOR_REVIEW_PORT = [string]$ReviewPort
$env:COUNSELOR_DSH_URL = $dshUrl
$env:COUNSELOR_REVIEW_INSTANCE = $instanceId

# 后台观察器：等 DSH 加载插件、确认台监听后自动打开品牌首页。
# 只负责打开首页，不扫码、不填凭据、不发送任何消息。
$watcher = Start-Job -ArgumentList $homeUrl, $instanceId -ScriptBlock {
  param($url, $expectedInstanceId)
  for ($i = 0; $i -lt 180; $i++) {
    Start-Sleep -Seconds 1
    try {
      $r = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 2 -ErrorAction Stop
      if ($r.ok -eq $true -and $r.service -eq 'counselor-notification-review' -and [string]$r.instanceId -eq $expectedInstanceId) {
        Start-Process $url
        break
      }
    } catch { }
  }
}

$dshArgs = @('--profile', $Profile, '--no-open')
if ($Port -gt 0) { $dshArgs += @('--port', [string]$Port) }

$exitCode = 0
$launchError = $null
try {
  & $npx --yes "@deepseek-ai/dsh@$DshVersion" @dshArgs
  $exitCode = $LASTEXITCODE
} catch {
  $launchError = $_.Exception.Message
  $exitCode = 1
} finally {
  Stop-Job $watcher -ErrorAction SilentlyContinue
  Remove-Job $watcher -Force -ErrorAction SilentlyContinue
}
if ($exitCode -ne 0) {
  $detail = if ($launchError) { "：$launchError" } else { "（退出码 $exitCode）" }
  [Console]::Error.WriteLine("DSH 启动失败$detail。请查看上方 npx 输出；未打开品牌首页。")
  exit $exitCode
}
