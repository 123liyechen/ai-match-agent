#Requires -Version 5.1
# Offline regression for scripts/runtime.ps1 (no network download in the normal test run).
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ('ai-match-runtime-test-' + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Force -Path $tmpRoot)
$oldLocal = $env:LOCALAPPDATA
function Assert-EqualValue {
  param($Expected, $Actual, [string]$Label)
  if ($Expected -ne $Actual) { throw "ASSERT [$Label]: expected '$Expected', got '$Actual'" }
}
try {
  $env:LOCALAPPDATA = Join-Path $tmpRoot 'localappdata'
  . (Join-Path $repoRoot 'scripts\runtime.ps1')

  foreach ($case in @(
    @('v24.22.3', $true), @('24.24.0', $true), @('v24.23.0', $true), @('v24.22.2', $false),
    @('v26.13.1', $true), @('v26.13.0', $false), @('v26.8.2', $false), @('v25.0.0', $false),
    @('v27.0.0', $true), @('v23.11.1', $false), @('not-a-version', $false)
  )) {
    Assert-EqualValue $case[1] (Test-AiMatchDshNodeVersion -Version $case[0]) "engines $($case[0])"
  }
  Assert-EqualValue (Join-Path $env:LOCALAPPDATA 'ai-match-agent\runtime') (Get-AiMatchDefaultRuntimeDir) 'default dir'
  $custom = Join-Path $tmpRoot 'My Runtime 运行环境'
  Assert-EqualValue ([IO.Path]::GetFullPath($custom)) (Resolve-AiMatchRuntimeDir -RuntimeDir $custom) 'custom dir'
  foreach ($bad in @('C:\', 'D:\')) {
    $rejected = $false
    try { [void](Resolve-AiMatchRuntimeDir -RuntimeDir $bad) } catch { $rejected = $true }
    Assert-EqualValue $true $rejected "root rejected $bad"
  }

  $fakeNode = [pscustomobject]@{ version = '24.24.0'; dir = (Join-Path $custom 'node'); exe = (Join-Path $custom 'node\node.exe'); npmCmd = (Join-Path $custom 'node\npm.cmd'); npxCmd = (Join-Path $custom 'node\npx.cmd') }
  $fakePnpm = [pscustomobject]@{ version = '12.4.2'; dir = (Join-Path $custom 'pnpm'); cmd = (Join-Path $custom 'pnpm\pnpm.cmd') }
  $saved = Save-AiMatchRuntimeDescriptor -RuntimeDir $custom -NodeInfo $fakeNode -PnpmInfo $fakePnpm
  Assert-EqualValue $custom $saved.runtimeDir 'saved runtime dir'
  Assert-EqualValue $custom (Read-AiMatchRuntimeInfo).runtimeDir 'locator roundtrip'
  Assert-EqualValue $fakeNode.exe (Read-AiMatchRuntimeInfo -RuntimeDir $custom).node.exe 'node descriptor roundtrip'
  Assert-EqualValue $fakePnpm.version (Read-AiMatchRuntimeInfo -RuntimeDir $custom).pnpm.version 'pnpm descriptor roundtrip'
  $beforePath = $env:PATH
  Assert-EqualValue $false (Enable-AiMatchRuntime -Info (Read-AiMatchRuntimeInfo -RuntimeDir $custom)) 'missing binary is not enabled'
  Assert-EqualValue $beforePath $env:PATH 'PATH unchanged without real binaries'

  $invalidRejected = $false
  try { [void](Install-AiMatchPortableNode -RuntimeDir $custom -Version '25.0.0') } catch { $invalidRejected = ($_.Exception.Message -match '不满足 DSH engines') }
  Assert-EqualValue $true $invalidRejected 'unsupported managed Node version rejected before download'
  $pnpmRejected = $false
  try { [void](Install-AiMatchPortablePnpm -RuntimeDir $custom -Version 'not-a-version' -NodeInfo $fakeNode) } catch { $pnpmRejected = $true }
  Assert-EqualValue $true $pnpmRejected 'invalid pnpm version rejected'

  $unmanaged = Join-Path $tmpRoot 'unmanaged'
  $keepDir = Join-Path $unmanaged 'node'
  [void](New-Item -ItemType Directory -Force -Path $keepDir)
  $keepFile = Join-Path $keepDir 'keep.txt'
  Set-Content -LiteralPath $keepFile -Value 'must not be overwritten' -Encoding UTF8
  $overwriteRejected = $false
  try { [void](Install-AiMatchPortableNode -RuntimeDir $unmanaged -Version '24.24.0') } catch { $overwriteRejected = ($_.Exception.Message -match '不是本脚本管理') }
  Assert-EqualValue $true $overwriteRejected 'existing unmanaged node directory rejected'
  Assert-EqualValue $true (Test-Path -LiteralPath $keepFile) 'unmanaged user file preserved'

  Write-Output 'PowerShell runtime offline tests passed.'
} finally {
  $env:LOCALAPPDATA = $oldLocal
  if (Test-Path -LiteralPath $tmpRoot) { Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue }
}
