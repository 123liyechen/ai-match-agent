#Requires -Version 5.1
# Offline regression for setup.ps1's existing-profile repair and its judge-facing recovery path.
# Every fixture, link, backup, fake DSH_HOME and fake CLI log lives under one temporary directory.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $repoRoot 'scripts\profile.ps1')

$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ('ai-match-profile-test-' + [guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Force -Path $tmpRoot)
$script:assertions = 0
$script:savedEnv = @{}
$envNames = @('PATH', 'DSH_HOME', 'LOCALAPPDATA', 'npm_config_cache', 'npm_config_registry', 'AI_MATCH_FAKE_DSH_LOG')
foreach ($name in $envNames) { $script:savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }

function Assert-True {
  param([bool]$Condition, [string]$Label)
  $script:assertions++
  if (-not $Condition) { throw "ASSERT [$Label]: condition was false" }
}
function Assert-EqualValue {
  param($Expected, $Actual, [string]$Label)
  $script:assertions++
  if ($Expected -ne $Actual) { throw "ASSERT [$Label]: expected '$Expected', got '$Actual'" }
}
function Write-FixtureJson {
  param([string]$Path, $Value)
  $parent = Split-Path -Parent $Path
  if (-not [IO.Directory]::Exists($parent)) { [void][IO.Directory]::CreateDirectory($parent) }
  $json = ($Value | ConvertTo-Json -Depth 20) + "`n"
  [IO.File]::WriteAllText($Path, $json, [Text.UTF8Encoding]::new($false))
}
function Get-FileSha256 {
  param([string]$Path)
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash
}
function Remove-TestTree {
  param([string]$Path)
  if (-not [IO.Directory]::Exists($Path) -and -not [IO.File]::Exists($Path)) { return }
  $attributes = [IO.File]::GetAttributes($Path)
  $isDirectory = (($attributes -band [IO.FileAttributes]::Directory) -ne 0)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    # Delete only the reparse point itself; never follow it into its target.
    if ($isDirectory) { [IO.Directory]::Delete($Path, $false) } else { [IO.File]::Delete($Path) }
    return
  }
  if ($isDirectory) {
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($Path)) { Remove-TestTree -Path $child }
    [IO.Directory]::Delete($Path, $false)
  } else {
    [IO.File]::Delete($Path)
  }
}
function New-FixtureRepo {
  param([string]$Root)
  # Deliberately includes both spaces and non-ASCII characters.
  $repo = Join-Path $Root '仓库 路径 with spaces\ai-match-agent'
  [void](New-Item -ItemType Directory -Force -Path (Join-Path $repo 'deploy\counselor-preset'))
  Write-FixtureJson -Path (Join-Path $repo 'package.json') -Value ([ordered]@{
    name = '@counselor/notification-workflow'; version = '0.5.0-fixture'
    dsh = @{ bundle = @{ patch = './cordis.patch.yml' } }
  })
  [IO.File]::WriteAllText((Join-Path $repo 'cordis.patch.yml'), "[]`n", [Text.UTF8Encoding]::new($false))
  Write-FixtureJson -Path (Join-Path $repo 'deploy\counselor-preset\package.json') -Value ([ordered]@{
    name = '@counselor/agent-preset'; version = '0.1.0-fixture'
    dsh = @{ bundle = @{ patch = './cordis.patch.yml' } }
  })
  [IO.File]::WriteAllText((Join-Path $repo 'deploy\counselor-preset\cordis.patch.yml'), "[]`n", [Text.UTF8Encoding]::new($false))
  return $repo
}
function Get-ExpectedPackages {
  param([string]$RepoRoot)
  $items = @()
  foreach ($spec in $script:AiMatchLocalPackageSpecs) {
    $items += Get-AiMatchExpectedLocalPackage -RepoRoot $RepoRoot -Spec $spec
  }
  return $items
}
function Get-Backups {
  param([string]$DshHome)
  $root = Join-Path $DshHome 'backups\ai-match-agent'
  if (-not [IO.Directory]::Exists($root)) { return @() }
  return @(Get-ChildItem -Force -LiteralPath $root -Directory)
}
function New-HealthyProfileFixture {
  param([string]$ProfileDir, [string]$RepoRoot, [string]$ProfileName)
  $expected = @(Get-ExpectedPackages -RepoRoot $RepoRoot)
  $dependencies = [ordered]@{
    '@tencent-connect/dsh-qqbot' = '0.5.6'
    '@tencent-connect/qqbot-nodejs' = '1.1.0'
    '@counselor/notification-workflow' = $expected[0].Spec
    '@counselor/agent-preset' = $expected[1].Spec
    'fixture-unrelated-package' = '9.9.9'
  }
  Write-FixtureJson -Path (Join-Path $ProfileDir 'package.json') -Value ([ordered]@{
    name = "dsh-profile-$ProfileName"
    private = $true
    fixtureUnrelatedSetting = [ordered]@{ keep = $true; label = '必须保留' }
    dependencies = $dependencies
    dsh = @{ profile = @{ bundles = @(
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-extra-fixture',
      '@tencent-connect/dsh-qqbot', '@counselor/notification-workflow', '@counselor/agent-preset'
    ) } }
  })
  [IO.File]::WriteAllText((Join-Path $ProfileDir 'cordis.patch.yml'), "# LOCAL-ONLY-FAKE-BINDING state=must-survive`n[]`n", [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $ProfileDir 'fixture-binding.marker'), 'opaque-local-binding-fixture', [Text.UTF8Encoding]::new($false))
  $logs = Join-Path $ProfileDir '.plugin-manager\logs\operation-fixture'
  [void](New-Item -ItemType Directory -Force -Path $logs)
  [IO.File]::WriteAllText((Join-Path $logs 'pnpm.log'), 'fixture log must not be copied into backup', [Text.UTF8Encoding]::new($false))
  $links = Join-Path $ProfileDir 'node_modules\@counselor'
  [void](New-Item -ItemType Directory -Force -Path $links)
  foreach ($item in $expected) {
    [void](New-Item -ItemType Junction -Path (Join-Path $links ($item.Name.Split('/')[-1])) -Target $item.Target)
  }
  return $expected
}
function Invoke-SetupCaptured {
  param([string[]]$SetupArgs, [string]$LogPath)
  $old = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    & powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $script:setupUnderTest @SetupArgs *> $LogPath
    return $LASTEXITCODE
  } finally { $ErrorActionPreference = $old }
}
function Show-LogIfFailed {
  param([int]$Code, [string]$LogPath)
  if ($Code -ne 0 -and [IO.File]::Exists($LogPath)) {
    Write-Output "---- setup log ($LogPath) ----"
    Get-Content -LiteralPath $LogPath -Encoding UTF8 | ForEach-Object { Write-Output $_ }
    Write-Output '---- end setup log ----'
  }
}

try {
  # ================= A. Pure helper tests (no subprocess, no real DSH) =================
  $unitRoot = Join-Path $tmpRoot 'unit'
  $unitRepo = New-FixtureRepo -Root (Join-Path $unitRoot 'source 仓库')
  $unitHome = Join-Path $unitRoot 'dsh home'
  $expected = @(Get-ExpectedPackages -RepoRoot $unitRepo)

  # 1. Healthy profile, including spaces/non-ASCII repo path: read-only, no backup.
  $healthyDir = Join-Path $unitHome 'profiles\counselor-healthy'
  [void](New-HealthyProfileFixture -ProfileDir $healthyDir -RepoRoot $unitRepo -ProfileName 'counselor-healthy')
  $healthyManifestHash = Get-FileSha256 (Join-Path $healthyDir 'package.json')
  $healthyInspection = Get-AiMatchProfileInspection -ProfileDir $healthyDir -RepoRoot $unitRepo
  Assert-EqualValue 'Healthy' $healthyInspection.Status 'healthy status'
  Assert-EqualValue $false $healthyInspection.NeedsRepair 'healthy needs no repair'
  Assert-EqualValue 2 $healthyInspection.LocalPackages.Count 'healthy checks both local packages'
  Assert-True $healthyInspection.LocalPackages[0].LinkHealthy 'workflow junction healthy'
  Assert-True $healthyInspection.LocalPackages[1].LinkHealthy 'preset junction healthy'
  Assert-EqualValue $healthyManifestHash (Get-FileSha256 (Join-Path $healthyDir 'package.json')) 'inspection is read-only'
  Assert-EqualValue 0 @(Get-Backups $unitHome).Count 'healthy inspection creates no backup'

  # 2. Stale manifest paths + one link to another existing directory + one dangling junction.
  $staleDir = Join-Path $unitHome 'profiles\counselor-stale'
  [void](New-HealthyProfileFixture -ProfileDir $staleDir -RepoRoot $unitRepo -ProfileName 'counselor-stale')
  $staleManifestPath = Join-Path $staleDir 'package.json'
  $staleManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $staleManifestPath | ConvertFrom-Json
  $staleManifest.dependencies.'@counselor/notification-workflow' = 'link:C:/旧电脑/旧目录/ai-match-agent'
  $staleManifest.dependencies.'@counselor/agent-preset' = 'link:C:/旧电脑/旧目录/ai-match-agent/deploy/counselor-preset'
  Write-FixtureJson -Path $staleManifestPath -Value $staleManifest
  $staleManifestHash = Get-FileSha256 $staleManifestPath
  $oldTarget = Join-Path $unitRoot '旧仓库 with spaces\ai-match-agent'
  $oldPreset = Join-Path $oldTarget 'deploy\counselor-preset'
  [void](New-Item -ItemType Directory -Force -Path $oldPreset)
  foreach ($item in $expected) {
    $leaf = $item.Name.Split('/')[-1]
    $link = Join-Path $staleDir "node_modules\@counselor\$leaf"
    [IO.Directory]::Delete($link, $false)
    $target = if ($leaf -eq 'notification-workflow') { $oldTarget } else { $oldPreset }
    [void](New-Item -ItemType Junction -Path $link -Target $target)
  }
  [IO.Directory]::Delete($oldPreset, $true)  # preset link is now dangling; workflow link still points to another existing folder
  Assert-True (-not [IO.File]::Exists((Join-Path $staleDir 'node_modules\@counselor\agent-preset\package.json'))) 'fixture has dangling junction'
  $staleCordisPath = Join-Path $staleDir 'cordis.patch.yml'
  $staleCordisHash = Get-FileSha256 $staleCordisPath
  $staleMarker = [IO.File]::ReadAllText((Join-Path $staleDir 'fixture-binding.marker'))
  $staleInspection = Get-AiMatchProfileInspection -ProfileDir $staleDir -RepoRoot $unitRepo
  Assert-EqualValue 'Repair' $staleInspection.Status 'stale/dangling classified repairable'
  Assert-True $staleInspection.CanRepair 'stale/dangling can repair'
  Assert-True ($staleInspection.RepairReasons.Count -ge 4) 'stale reasons list manifest and link problems'
  $repair = Repair-AiMatchProfile -Inspection $staleInspection -DshHome $unitHome -Profile 'counselor-stale'
  Assert-True $repair.Repaired 'stale/dangling repaired'
  Assert-True ([IO.Directory]::Exists($repair.BackupDir)) 'backup directory exists'
  Assert-True ($repair.BackupDir.StartsWith((Join-Path $unitHome 'backups\ai-match-agent'), [StringComparison]::OrdinalIgnoreCase)) 'backup outside profiles tree'
  Assert-EqualValue $staleManifestHash (Get-FileSha256 (Join-Path $repair.BackupDir 'package.json')) 'backup keeps original manifest bytes'
  Assert-EqualValue $staleCordisHash (Get-FileSha256 (Join-Path $repair.BackupDir 'cordis.patch.yml')) 'backup keeps fake binding/config file'
  Assert-EqualValue 'opaque-local-binding-fixture' ([IO.File]::ReadAllText((Join-Path $repair.BackupDir 'fixture-binding.marker'))) 'backup keeps other root state'
  Assert-True (-not [IO.Directory]::Exists((Join-Path $repair.BackupDir 'node_modules'))) 'backup excludes node_modules'
  Assert-True (-not [IO.Directory]::Exists((Join-Path $repair.BackupDir '.plugin-manager'))) 'backup excludes plugin-manager logs'
  Assert-EqualValue $staleCordisHash (Get-FileSha256 $staleCordisPath) 'repair leaves cordis.patch.yml untouched'
  Assert-EqualValue $staleMarker ([IO.File]::ReadAllText((Join-Path $staleDir 'fixture-binding.marker'))) 'repair preserves binding marker'
  Assert-EqualValue 'Healthy' $repair.InspectionAfter.Status 'repaired profile passes inspection'
  Assert-EqualValue 1 @(Get-Backups $unitHome).Count 'one repair creates one backup'
  $repairedManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $staleManifestPath | ConvertFrom-Json
  Assert-EqualValue $expected[0].Spec ([string]$repairedManifest.dependencies.'@counselor/notification-workflow') 'workflow spec repaired to current repo'
  Assert-EqualValue $expected[1].Spec ([string]$repairedManifest.dependencies.'@counselor/agent-preset') 'preset spec repaired to current repo'
  Assert-EqualValue '0.5.6' ([string]$repairedManifest.dependencies.'@tencent-connect/dsh-qqbot') 'QQ dependency preserved'
  Assert-EqualValue '9.9.9' ([string]$repairedManifest.dependencies.'fixture-unrelated-package') 'unrelated dependency preserved'
  Assert-EqualValue '必须保留' ([string]$repairedManifest.fixtureUnrelatedSetting.label) 'unrelated manifest data preserved'
  Assert-EqualValue $true ([bool]$repairedManifest.fixtureUnrelatedSetting.keep) 'boolean manifest data preserved'
  foreach ($item in $expected) {
    $leaf = $item.Name.Split('/')[-1]
    $link = Join-Path $staleDir "node_modules\@counselor\$leaf"
    $linkInfo = Get-Item -Force -LiteralPath $link
    Assert-EqualValue 'Junction' ([string]$linkInfo.LinkType) "$leaf is a junction after repair"
    Assert-EqualValue $item.Target (ConvertTo-AiMatchNormalizedPath -Path ([string](@($linkInfo.Target) | Select-Object -First 1))) "$leaf points at current repo fixture"
    Assert-True ([IO.File]::Exists((Join-Path $link 'package.json'))) "$leaf resolves through repaired junction"
  }
  $expectedBundleOrder = '@deepseek-ai/dsh-base,@deepseek-ai/dsh-web-app,@deepseek-ai/dsh-extra-fixture,@tencent-connect/dsh-qqbot,@counselor/notification-workflow,@counselor/agent-preset'
  Assert-EqualValue $expectedBundleOrder (@($repairedManifest.dsh.profile.bundles) -join ',') 'bundle order and unrelated bundle preserved'
  $backupOldManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repair.BackupDir 'package.json') | ConvertFrom-Json
  Assert-True (([string]$backupOldManifest.dependencies.'@counselor/notification-workflow') -like 'link:C:/旧电脑/*') 'backup retains old manifest for rollback'
  $afterRepeatInspect = Get-AiMatchProfileInspection -ProfileDir $staleDir -RepoRoot $unitRepo
  Assert-EqualValue 'Healthy' $afterRepeatInspect.Status 'second inspection is healthy'
  Assert-EqualValue 1 @(Get-Backups $unitHome).Count 'healthy reinspection makes no additional backup'

  # 3. Only manifest is stale; already-correct junctions should stay in place.
  $manifestOnlyDir = Join-Path $unitHome 'profiles\counselor-manifest-only'
  [void](New-HealthyProfileFixture -ProfileDir $manifestOnlyDir -RepoRoot $unitRepo -ProfileName 'counselor-manifest-only')
  $manifestOnlyExpectedTargets = @()
  foreach ($item in $expected) {
    $leaf = $item.Name.Split('/')[-1]
    $target = @((Get-Item -Force -LiteralPath (Join-Path $manifestOnlyDir "node_modules\@counselor\$leaf")).Target) -join ';'
    $manifestOnlyExpectedTargets += $target
  }
  $manifestOnlyPath = Join-Path $manifestOnlyDir 'package.json'
  $manifestOnly = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestOnlyPath | ConvertFrom-Json
  $manifestOnly.dependencies.'@counselor/notification-workflow' = 'link:D:/old/ai-match-agent'
  $manifestOnly.dependencies.'@counselor/agent-preset' = 'link:D:/old/ai-match-agent/deploy/counselor-preset'
  Write-FixtureJson -Path $manifestOnlyPath -Value $manifestOnly
  $manifestOnlyHash = Get-FileSha256 $manifestOnlyPath
  $manifestOnlyInspection = Get-AiMatchProfileInspection -ProfileDir $manifestOnlyDir -RepoRoot $unitRepo
  Assert-EqualValue 'Repair' $manifestOnlyInspection.Status 'manifest-only stale classified repair'
  $manifestOnlyRepair = Repair-AiMatchProfile -Inspection $manifestOnlyInspection -DshHome $unitHome -Profile 'counselor-manifest-only'
  Assert-EqualValue 'Healthy' $manifestOnlyRepair.InspectionAfter.Status 'manifest-only repair result healthy'
  Assert-EqualValue $manifestOnlyHash (Get-FileSha256 (Join-Path $manifestOnlyRepair.BackupDir 'package.json')) 'manifest-only backup retains old manifest'
  foreach ($item in $expected) {
    $leaf = $item.Name.Split('/')[-1]
    $target = @((Get-Item -Force -LiteralPath (Join-Path $manifestOnlyDir "node_modules\@counselor\$leaf")).Target) -join ';'
    Assert-EqualValue $manifestOnlyExpectedTargets[($expected.IndexOf($item))] $target "$leaf junction untouched when already correct"
  }

  # 4. Manifest already current, but one junction points elsewhere and the other is missing.
  $linksOnlyDir = Join-Path $unitHome 'profiles\counselor-links-only'
  [void](New-HealthyProfileFixture -ProfileDir $linksOnlyDir -RepoRoot $unitRepo -ProfileName 'counselor-links-only')
  $linksOnlyManifestHash = Get-FileSha256 (Join-Path $linksOnlyDir 'package.json')
  $otherTarget = Join-Path $unitRoot 'another existing dir'
  [void](New-Item -ItemType Directory -Force -Path $otherTarget)
  $workflowLink = Join-Path $linksOnlyDir 'node_modules\@counselor\notification-workflow'
  [IO.Directory]::Delete($workflowLink, $false)
  [void](New-Item -ItemType Junction -Path $workflowLink -Target $otherTarget)
  [IO.Directory]::Delete((Join-Path $linksOnlyDir 'node_modules\@counselor\agent-preset'), $false)
  $linksOnlyInspection = Get-AiMatchProfileInspection -ProfileDir $linksOnlyDir -RepoRoot $unitRepo
  Assert-EqualValue 'Repair' $linksOnlyInspection.Status 'wrong/missing junctions classified repair'
  $linksOnlyRepair = Repair-AiMatchProfile -Inspection $linksOnlyInspection -DshHome $unitHome -Profile 'counselor-links-only'
  Assert-EqualValue 'Healthy' $linksOnlyRepair.InspectionAfter.Status 'links-only repair result healthy'
  Assert-EqualValue $linksOnlyManifestHash (Get-FileSha256 (Join-Path $linksOnlyDir 'package.json')) 'links-only repair rewrites manifest semantically/canonically'
  Assert-True ([IO.File]::Exists((Join-Path $workflowLink 'package.json'))) 'wrong junction replaced with current repo'
  Assert-True ([IO.File]::Exists((Join-Path $linksOnlyDir 'node_modules\@counselor\agent-preset\package.json'))) 'missing junction recreated'

  # 5. Dependencies and links healthy but bundle registration was lost: restore selection in canonical relative order.
  $bundleDir = Join-Path $unitHome 'profiles\counselor-bundles'
  [void](New-HealthyProfileFixture -ProfileDir $bundleDir -RepoRoot $unitRepo -ProfileName 'counselor-bundles')
  $bundleManifestPath = Join-Path $bundleDir 'package.json'
  $bundleManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $bundleManifestPath | ConvertFrom-Json
  $bundleManifest.dsh.profile.bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-extra-fixture', '@tencent-connect/dsh-qqbot', '@counselor/agent-preset')
  Write-FixtureJson -Path $bundleManifestPath -Value $bundleManifest
  $bundleInspection = Get-AiMatchProfileInspection -ProfileDir $bundleDir -RepoRoot $unitRepo
  Assert-EqualValue 'Repair' $bundleInspection.Status 'missing bundle entries classified repair'
  $bundleRepair = Repair-AiMatchProfile -Inspection $bundleInspection -DshHome $unitHome -Profile 'counselor-bundles'
  Assert-EqualValue 'Healthy' $bundleRepair.InspectionAfter.Status 'bundle repair result healthy'
  $bundleAfter = Get-Content -Raw -Encoding UTF8 -LiteralPath $bundleManifestPath | ConvertFrom-Json
  Assert-EqualValue $expectedBundleOrder (@($bundleAfter.dsh.profile.bundles) -join ',') 'missing bundles inserted before later project bundles'

  # 6. Interrupted before any local package was registered: resume is not a repair and makes no backup.
  $partialDir = Join-Path $unitHome 'profiles\counselor-fresh-partial'
  Write-FixtureJson -Path (Join-Path $partialDir 'package.json') -Value ([ordered]@{
    name = 'dsh-profile-counselor-fresh-partial'; private = $true; dependencies = [ordered]@{}
    dsh = @{ profile = @{ bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app') } }
  })
  [IO.File]::WriteAllText((Join-Path $partialDir 'cordis.patch.yml'), "# fake partial binding`n[]`n", [Text.UTF8Encoding]::new($false))
  $partialInspection = Get-AiMatchProfileInspection -ProfileDir $partialDir -RepoRoot $unitRepo
  Assert-EqualValue 'Incomplete' $partialInspection.Status 'template-only profile classified incomplete'
  Assert-EqualValue $false $partialInspection.NeedsRepair 'incomplete profile not marked for link repair'
  $partialRejected = $false
  try { [void](Repair-AiMatchProfile -Inspection $partialInspection -DshHome $unitHome -Profile 'counselor-fresh-partial') } catch { $partialRejected = $true }
  Assert-True $partialRejected 'repair helper refuses non-repair state'

  # 7. Corrupt JSON / wrong shape / ordinary directory are refused without modifying original.
  $badJsonDir = Join-Path $unitHome 'profiles\counselor-bad-json'
  [void](New-Item -ItemType Directory -Force -Path $badJsonDir)
  $badJsonPath = Join-Path $badJsonDir 'package.json'
  [IO.File]::WriteAllText($badJsonPath, '{"name":"dsh-profile-counselor","dependencies":{', [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $badJsonDir 'cordis.patch.yml'), "# fake corrupt-profile binding`n[]`n", [Text.UTF8Encoding]::new($false))
  $badJsonHash = Get-FileSha256 $badJsonPath
  $badJsonInspection = Get-AiMatchProfileInspection -ProfileDir $badJsonDir -RepoRoot $unitRepo
  Assert-EqualValue 'Unusable' $badJsonInspection.Status 'truncated package.json unusable'
  Assert-True ((@($badJsonInspection.Errors) -join ' ') -match '无法解析') 'truncated JSON yields specific error'
  Assert-EqualValue $badJsonHash (Get-FileSha256 $badJsonPath) 'corrupt inspection leaves file byte-identical'
  $badBackup = Backup-AiMatchProfile -ProfileDir $badJsonDir -DshHome $unitHome -Profile 'counselor-bad-json'
  Assert-EqualValue $badJsonHash (Get-FileSha256 (Join-Path $badBackup 'package.json')) 'corrupt manifest can be backed up for evidence'
  Assert-True ([IO.File]::Exists((Join-Path $badBackup 'cordis.patch.yml'))) 'corrupt profile binding file backed up'
  Assert-EqualValue $badJsonHash (Get-FileSha256 $badJsonPath) 'backup does not alter corrupt original'

  $badShapeDir = Join-Path $unitHome 'profiles\counselor-bad-shape'
  [void](New-HealthyProfileFixture -ProfileDir $badShapeDir -RepoRoot $unitRepo -ProfileName 'counselor-bad-shape')
  $badShapePath = Join-Path $badShapeDir 'package.json'
  $badShape = Get-Content -Raw -Encoding UTF8 -LiteralPath $badShapePath | ConvertFrom-Json
  $badShape.dependencies = @('not-an-object')
  Write-FixtureJson -Path $badShapePath -Value $badShape
  $badShapeHash = Get-FileSha256 $badShapePath
  $badShapeInspection = Get-AiMatchProfileInspection -ProfileDir $badShapeDir -RepoRoot $unitRepo
  Assert-EqualValue 'Unusable' $badShapeInspection.Status 'array dependencies unusable'
  Assert-True ((@($badShapeInspection.Errors) -join ' ') -match 'dependencies') 'wrong dependencies shape yields specific error'
  Assert-EqualValue $badShapeHash (Get-FileSha256 $badShapePath) 'wrong dependencies shape untouched'

  $ordinaryDir = Join-Path $unitHome 'profiles\counselor-ordinary-dir'
  [void](New-HealthyProfileFixture -ProfileDir $ordinaryDir -RepoRoot $unitRepo -ProfileName 'counselor-ordinary-dir')
  $ordinaryLink = Join-Path $ordinaryDir 'node_modules\@counselor\notification-workflow'
  [IO.Directory]::Delete($ordinaryLink, $false)
  [void](New-Item -ItemType Directory -Force -Path $ordinaryLink)
  [IO.File]::WriteAllText((Join-Path $ordinaryLink 'must-not-be-deleted.txt'), 'user-file', [Text.UTF8Encoding]::new($false))
  $ordinaryInspection = Get-AiMatchProfileInspection -ProfileDir $ordinaryDir -RepoRoot $unitRepo
  Assert-EqualValue 'Unusable' $ordinaryInspection.Status 'ordinary directory at link path refused'
  Assert-True ([IO.File]::Exists((Join-Path $ordinaryLink 'must-not-be-deleted.txt'))) 'ordinary directory contents never deleted'
  Assert-True $ordinaryInspection.Errors.Count -gt 0 'ordinary directory yields explanation'

  # ================= B. Real setup.ps1 subprocess with a deterministic fake DSH CLI =================
  $intRoot = Join-Path $tmpRoot 'integration'
  $intRepo = New-FixtureRepo -Root (Join-Path $intRoot '当前 仓库 path spacing')
  # Run the real setup/runtime/profile scripts from this spaces+Chinese path.
  [void](New-Item -ItemType Directory -Force -Path (Join-Path $intRepo 'scripts'))
  foreach ($scriptName in @('setup.ps1', 'runtime.ps1', 'profile.ps1')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot "scripts\$scriptName") -Destination (Join-Path $intRepo "scripts\$scriptName")
  }
  $script:setupUnderTest = Join-Path $intRepo 'scripts\setup.ps1'
  $intHome = Join-Path $intRoot 'isolated dsh home'
  $intLocal = Join-Path $intRoot 'localappdata'
  $intCache = Join-Path $intRoot 'npm cache'
  $fakeBin = Join-Path $intRoot 'fake bin'
  [void](New-Item -ItemType Directory -Force -Path $intHome, $intLocal, $intCache, $fakeBin)
  $nodeExe = (Get-Command node.cmd -ErrorAction SilentlyContinue).Source
  if (-not $nodeExe) { $nodeExe = (Get-Command node.exe -ErrorAction Stop).Source }
  $fakeCli = Join-Path $repoRoot 'tests\fake-dsh-cli.cjs'
  $cmdText = "@echo off`r`n`"$nodeExe`" `"$fakeCli`" %*`r`n"
  [IO.File]::WriteAllText((Join-Path $fakeBin 'npx.cmd'), $cmdText, [Text.UTF8Encoding]::new($false))
  $fakeLog = Join-Path $intRoot 'fake-dsh-argv.jsonl'
  $env:PATH = "$fakeBin;$($script:savedEnv['PATH'])"
  $env:DSH_HOME = $intHome
  $env:LOCALAPPDATA = $intLocal
  $env:npm_config_cache = $intCache
  $env:npm_config_registry = 'https://registry.invalid/'
  $env:AI_MATCH_FAKE_DSH_LOG = $fakeLog
  $intExpected = @(Get-ExpectedPackages -RepoRoot $intRepo)
  $registryArgs = @('-Registry', 'https://registry.invalid/')

  # 8. Fresh profile: no repair/backup, all dependencies and links installed.
  $firstLog = Join-Path $intRoot '01-first.log'
  $firstCode = Invoke-SetupCaptured -SetupArgs $registryArgs -LogPath $firstLog
  Show-LogIfFailed -Code $firstCode -LogPath $firstLog
  Assert-EqualValue 0 $firstCode 'fresh setup exit code'
  $intProfile = Join-Path $intHome 'profiles\counselor'
  $intManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $intProfile 'package.json') | ConvertFrom-Json
  Assert-EqualValue '0.5.6' ([string]$intManifest.dependencies.'@tencent-connect/dsh-qqbot') 'fresh QQ dependency'
  Assert-EqualValue '1.1.0' ([string]$intManifest.dependencies.'@tencent-connect/qqbot-nodejs') 'fresh SDK dependency'
  Assert-EqualValue $intExpected[0].Spec ([string]$intManifest.dependencies.'@counselor/notification-workflow') 'fresh workflow link spec'
  Assert-EqualValue $intExpected[1].Spec ([string]$intManifest.dependencies.'@counselor/agent-preset') 'fresh preset link spec'
  $freshBundleOrder = '@deepseek-ai/dsh-base,@deepseek-ai/dsh-web-app,@tencent-connect/dsh-qqbot,@counselor/notification-workflow,@counselor/agent-preset'
  Assert-EqualValue $freshBundleOrder (@($intManifest.dsh.profile.bundles) -join ',') 'fresh bundle selection'
  Assert-EqualValue 'Healthy' (Get-AiMatchProfileInspection -ProfileDir $intProfile -RepoRoot $intRepo).Status 'fresh fake-installed profile healthy'
  Assert-EqualValue 0 @(Get-Backups $intHome).Count 'fresh install creates no backup'
  $firstEntries = @(Get-Content -LiteralPath $fakeLog -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json })
  Assert-EqualValue 1 @($firstEntries | Where-Object { $_.argv -contains '--dump-config' }).Count 'fresh setup initializes profile through DSH'
  Assert-EqualValue 4 @($firstEntries | Where-Object { $_.argv -contains 'plugin' -and $_.argv -contains 'add' }).Count 'fresh setup adds four components'

  # 9. Healthy rerun is idempotent and does not create a backup.
  $healthyManifestIntHash = Get-FileSha256 (Join-Path $intProfile 'package.json')
  $healthyPatchIntHash = Get-FileSha256 (Join-Path $intProfile 'cordis.patch.yml')
  Remove-Item -LiteralPath $fakeLog -Force
  $secondLog = Join-Path $intRoot '02-healthy-rerun.log'
  $secondCode = Invoke-SetupCaptured -SetupArgs $registryArgs -LogPath $secondLog
  Show-LogIfFailed -Code $secondCode -LogPath $secondLog
  Assert-EqualValue 0 $secondCode 'healthy rerun exit code'
  Assert-True ((Get-Content -Raw -Encoding UTF8 -LiteralPath $secondLog) -match '本地组件完好') 'healthy rerun reports reuse'
  Assert-EqualValue $healthyManifestIntHash (Get-FileSha256 (Join-Path $intProfile 'package.json')) 'healthy rerun leaves manifest unchanged'
  Assert-EqualValue $healthyPatchIntHash (Get-FileSha256 (Join-Path $intProfile 'cordis.patch.yml')) 'healthy rerun leaves patch unchanged'
  Assert-EqualValue 0 @(Get-Backups $intHome).Count 'healthy rerun creates no backup'
  Assert-EqualValue 4 @(Get-Content -LiteralPath $fakeLog -Encoding UTF8 | Where-Object { $_ -match '"add"' }).Count 'healthy rerun still runs normal add checks'

  # 10. Real setup path: old paths + mispointed/dangling junctions -> backup -> repair -> install -> self-check.
  $intPatchPath = Join-Path $intProfile 'cordis.patch.yml'
  $intPatchText = [IO.File]::ReadAllText($intPatchPath, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText($intPatchPath, "# LOCAL-ONLY-FAKE-BINDING integration=must-survive`n$intPatchText", [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $intProfile 'fixture-binding.marker'), 'integration-binding-keep', [Text.UTF8Encoding]::new($false))
  $intPatchHash = Get-FileSha256 $intPatchPath
  $intManifestPath = Join-Path $intProfile 'package.json'
  $damagedManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $intManifestPath | ConvertFrom-Json
  $damagedManifest.dependencies.'@counselor/notification-workflow' = 'link:C:/2345Downloads/2026旧项目/ai-match-agent'
  $damagedManifest.dependencies.'@counselor/agent-preset' = 'link:C:/2345Downloads/2026旧项目/ai-match-agent/deploy/counselor-preset'
  Write-FixtureJson -Path $intManifestPath -Value $damagedManifest
  $damagedManifestHash = Get-FileSha256 $intManifestPath
  $intOld = Join-Path $intRoot '旧仓库 26.12\ai-match-agent'
  $intOldPreset = Join-Path $intOld 'deploy\counselor-preset'
  [void](New-Item -ItemType Directory -Force -Path $intOldPreset)
  [IO.Directory]::Delete((Join-Path $intProfile 'node_modules\@counselor\notification-workflow'), $false)
  [IO.Directory]::Delete((Join-Path $intProfile 'node_modules\@counselor\agent-preset'), $false)
  [void](New-Item -ItemType Junction -Path (Join-Path $intProfile 'node_modules\@counselor\notification-workflow') -Target $intOld)
  [void](New-Item -ItemType Junction -Path (Join-Path $intProfile 'node_modules\@counselor\agent-preset') -Target $intOldPreset)
  [IO.Directory]::Delete($intOldPreset, $true)
  Remove-Item -LiteralPath $fakeLog -Force
  $repairLog = Join-Path $intRoot '03-auto-repair.log'
  $repairCode = Invoke-SetupCaptured -SetupArgs $registryArgs -LogPath $repairLog
  Show-LogIfFailed -Code $repairCode -LogPath $repairLog
  Assert-EqualValue 0 $repairCode 'auto repair setup exit code'
  $repairText = Get-Content -Raw -Encoding UTF8 -LiteralPath $repairLog
  Assert-True ($repairText -match '检测到已有 profile') 'setup reports stale profile repair'
  Assert-True ($repairText -match '修复前已备份') 'setup reports backup before repair'
  Assert-True ($repairText -match '部署后自检通过') 'setup performs post-install self-check'
  $afterRepairBackups = @(Get-Backups $intHome)
  Assert-EqualValue 1 $afterRepairBackups.Count 'auto repair creates one backup'
  $autoBackup = $afterRepairBackups[0]
  Assert-True ([IO.Directory]::Exists($autoBackup.FullName)) 'auto backup path exists'
  Assert-True ($autoBackup.Name -like 'counselor-*') 'auto backup named after profile'
  Assert-EqualValue $damagedManifestHash (Get-FileSha256 (Join-Path $autoBackup.FullName 'package.json')) 'auto backup retains damaged manifest'
  Assert-EqualValue $intPatchHash (Get-FileSha256 (Join-Path $autoBackup.FullName 'cordis.patch.yml')) 'auto backup retains bound patch'
  Assert-EqualValue 'integration-binding-keep' ([IO.File]::ReadAllText((Join-Path $autoBackup.FullName 'fixture-binding.marker'))) 'auto backup retains additional binding state'
  Assert-True (-not [IO.Directory]::Exists((Join-Path $autoBackup.FullName 'node_modules'))) 'auto backup excludes live node_modules'
  Assert-EqualValue $intPatchHash (Get-FileSha256 $intPatchPath) 'auto repair does not alter patch after DSH adds'
  Assert-EqualValue 'integration-binding-keep' ([IO.File]::ReadAllText((Join-Path $intProfile 'fixture-binding.marker'))) 'auto repair preserves binding state after DSH adds'
  $afterRepairManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $intManifestPath | ConvertFrom-Json
  Assert-EqualValue $intExpected[0].Spec ([string]$afterRepairManifest.dependencies.'@counselor/notification-workflow') 'auto-repaired workflow spec'
  Assert-EqualValue $intExpected[1].Spec ([string]$afterRepairManifest.dependencies.'@counselor/agent-preset') 'auto-repaired preset spec'
  Assert-EqualValue 'Healthy' (Get-AiMatchProfileInspection -ProfileDir $intProfile -RepoRoot $intRepo).Status 'auto-repaired profile healthy'
  $repairCalls = @(Get-Content -LiteralPath $fakeLog -Encoding UTF8 | Where-Object { $_ -match '"add"' })
  Assert-EqualValue 4 $repairCalls.Count 'DSH add steps run only after in-script repair'

  # 11. Interrupted profile with only template bundles: resume without backup; DSH adds missing components.
  $partialName = 'partial-case'
  $intPartial = Join-Path $intHome "profiles\$partialName"
  Write-FixtureJson -Path (Join-Path $intPartial 'package.json') -Value ([ordered]@{
    name = "dsh-profile-$partialName"; private = $true; dependencies = [ordered]@{}
    dsh = @{ profile = @{ bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app') } }
  })
  $partialPatch = "# LOCAL-ONLY-FAKE-BINDING partial=must-survive`n[]`n"
  [IO.File]::WriteAllText((Join-Path $intPartial 'cordis.patch.yml'), $partialPatch, [Text.UTF8Encoding]::new($false))
  $partialPatchHash = Get-FileSha256 (Join-Path $intPartial 'cordis.patch.yml')
  $partialManifestHashBefore = Get-FileSha256 (Join-Path $intPartial 'package.json')
  Remove-Item -LiteralPath $fakeLog -Force
  $partialLog = Join-Path $intRoot '04-partial-resume.log'
  $partialCode = Invoke-SetupCaptured -SetupArgs ($registryArgs + @('-Profile', $partialName)) -LogPath $partialLog
  Show-LogIfFailed -Code $partialCode -LogPath $partialLog
  Assert-EqualValue 0 $partialCode 'partial resume exit code'
  Assert-True ((Get-Content -Raw -Encoding UTF8 -LiteralPath $partialLog) -match '上次安装未完成') 'partial profile reported as interrupted install'
  $partialAfter = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $intPartial 'package.json') | ConvertFrom-Json
  Assert-EqualValue $freshBundleOrder (@($partialAfter.dsh.profile.bundles) -join ',') 'partial resume installs all missing components in order'
  Assert-EqualValue $partialPatchHash (Get-FileSha256 (Join-Path $intPartial 'cordis.patch.yml')) 'partial resume leaves patch unchanged'
  Assert-EqualValue 'Healthy' (Get-AiMatchProfileInspection -ProfileDir $intPartial -RepoRoot $intRepo).Status 'partial resume ends healthy'
  Assert-EqualValue 1 @(Get-Backups $intHome).Count 'partial resume creates no additional backup'

  # 12. Truly corrupt manifest: stop before any plugin command; original kept, evidence backed up, actionable error.
  $corruptName = 'corrupt-case'
  $intCorrupt = Join-Path $intHome "profiles\$corruptName"
  [void](New-Item -ItemType Directory -Force -Path $intCorrupt)
  $corruptManifestPath = Join-Path $intCorrupt 'package.json'
  [IO.File]::WriteAllText($corruptManifestPath, '{"name":"dsh-profile-corrupt-case","dependencies":{', [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText((Join-Path $intCorrupt 'cordis.patch.yml'), "# LOCAL-ONLY-FAKE-BINDING corrupt=must-survive`n[]`n", [Text.UTF8Encoding]::new($false))
  $corruptManifestHash = Get-FileSha256 $corruptManifestPath
  $corruptPatchHash = Get-FileSha256 (Join-Path $intCorrupt 'cordis.patch.yml')
  Remove-Item -LiteralPath $fakeLog -Force
  $corruptLog = Join-Path $intRoot '05-corrupt-refused.log'
  $corruptCode = Invoke-SetupCaptured -SetupArgs ($registryArgs + @('-Profile', $corruptName)) -LogPath $corruptLog
  Assert-True ($corruptCode -ne 0) 'corrupt profile makes setup fail nonzero'
  $corruptText = Get-Content -Raw -Encoding UTF8 -LiteralPath $corruptLog
  Assert-True ($corruptText -match '无法安全自动修复') 'corrupt profile gets explicit refusal'
  Assert-True ($corruptText -match 'README\.md') 'corrupt profile points to README troubleshooting'
  Assert-True ($corruptText -match '已备份现场') 'corrupt profile reports evidence backup'
  Assert-EqualValue $corruptManifestHash (Get-FileSha256 $corruptManifestPath) 'corrupt setup leaves manifest untouched'
  Assert-EqualValue $corruptPatchHash (Get-FileSha256 (Join-Path $intCorrupt 'cordis.patch.yml')) 'corrupt setup leaves patch untouched'
  $newCorruptBackups = @(Get-Backups $intHome | Where-Object { $_.Name -like "$corruptName-*" })
  Assert-EqualValue 1 $newCorruptBackups.Count 'corrupt profile evidence backup created'
  Assert-EqualValue $corruptManifestHash (Get-FileSha256 (Join-Path $newCorruptBackups[0].FullName 'package.json')) 'corrupt evidence backup byte-identical'
  Assert-EqualValue $corruptPatchHash (Get-FileSha256 (Join-Path $newCorruptBackups[0].FullName 'cordis.patch.yml')) 'corrupt evidence backup keeps binding file'
  $corruptCalls = @(Get-Content -LiteralPath $fakeLog -Encoding UTF8 | ForEach-Object { $_ | ConvertFrom-Json })
  Assert-EqualValue 0 @($corruptCalls | Where-Object { $_.argv -contains 'plugin' }).Count 'no DSH plugin command runs for corrupt profile'

  Write-Output "PowerShell profile repair offline tests passed ($($script:assertions) assertions)."
} finally {
  foreach ($name in $envNames) {
    if ($null -eq $script:savedEnv[$name]) {
      [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    } else {
      [Environment]::SetEnvironmentVariable($name, [string]$script:savedEnv[$name], 'Process')
    }
  }
  if ([IO.Directory]::Exists($tmpRoot) -or [IO.File]::Exists($tmpRoot)) {
    try { Remove-TestTree -Path $tmpRoot } catch { Write-Warning "profile tests cleanup failed: $($_.Exception.Message)" }
  }
}
