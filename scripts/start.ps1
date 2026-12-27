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

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1
  powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -Port 8080
#>
[CmdletBinding()]
param(
  [string]$Profile = 'counselor',
  [string]$DshVersion = '0.3.0-rc.4',
  [int]$Port = 0,
  [int]$ReviewPort = 43110
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot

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

Write-Host "启动「辅导员工作流智能体」专属 profile：$Profile" -ForegroundColor Cyan
Write-Host "  品牌首页（AI Match Agent）：$homeUrl" -ForegroundColor Green
Write-Host "  Agent 对话（DSH Web UI）：http://127.0.0.1:$webPort" -ForegroundColor Green
Write-Host "  离线演示（在仓库根目录运行，不连 QQ、不调真实模型）： node scripts\demo.mjs"
Write-Host "  按 Ctrl+C 停止。"
Write-Host ""

# 后台观察器：等 DSH 加载插件、确认台监听后自动打开品牌首页。
# 只负责打开首页，不扫码、不填凭据、不发送任何消息。
$watcher = Start-Job -ArgumentList $homeUrl -ScriptBlock {
  param($url)
  for ($i = 0; $i -lt 180; $i++) {
    Start-Sleep -Seconds 1
    try {
      $r = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 2 -ErrorAction Stop
      if ($r.ok -eq $true) { Start-Process $url; break }
    } catch { }
  }
}

$dshArgs = @('--profile', $Profile, '--no-open')
if ($Port -gt 0) { $dshArgs += @('--port', [string]$Port) }

try {
  & $npx --yes "@deepseek-ai/dsh@$DshVersion" @dshArgs
} finally {
  Stop-Job $watcher -ErrorAction SilentlyContinue
  Remove-Job $watcher -Force -ErrorAction SilentlyContinue
}
