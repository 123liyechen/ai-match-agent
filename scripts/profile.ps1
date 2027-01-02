#Requires -Version 5.1
<#
.SYNOPSIS
  检查并修复 ai-match-agent 专属 DSH profile 的本地目录链接。

.DESCRIPTION
  由 setup.ps1 dot-source。只处理本项目拥有的两个本地 link 依赖及对应的
  dsh.profile.bundles 登记：
    - @counselor/notification-workflow -> <仓库根目录>
    - @counselor/agent-preset          -> <仓库根目录>/deploy/counselor-preset

  profile 换目录/重新下载后，旧 profile 的 link: 仍可能指向以前的仓库。
  此时只修正 manifest 与 node_modules/@counselor 下的目录链接，不重建
  profile、不改 cordis.patch.yml、不读取或复制 desktop 的凭据。

  所有自动修复前先备份 profile 的普通配置/状态文件到
  <DSH_HOME>\backups\ai-match-agent\<profile>-<时间>；备份不包含 node_modules
  和 .plugin-manager 日志，但可能包含本机 QQ 配置，请勿提交或分享。
#>

$script:AiMatchLocalPackageSpecs = @(
  [pscustomobject]@{
    Name = '@counselor/notification-workflow'
    Label = '项目插件'
    RelativePath = ''
  }
  [pscustomobject]@{
    Name = '@counselor/agent-preset'
    Label = '专属 Agent preset'
    RelativePath = 'deploy\counselor-preset'
  }
)

function ConvertTo-AiMatchNormalizedPath {
  param([AllowNull()][string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
  $value = $Path.Trim().Trim('"')
  if ($value.StartsWith('Microsoft.PowerShell.Core\FileSystem::', [StringComparison]::OrdinalIgnoreCase)) {
    $value = $value.Substring('Microsoft.PowerShell.Core\FileSystem::'.Length)
  }
  if ($value.StartsWith('Global\', [StringComparison]::OrdinalIgnoreCase)) { $value = $value.Substring(7) }
  if ($value.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
    $value = '\\' + $value.Substring(8)
  } elseif ($value.StartsWith('\\?\') -or $value.StartsWith('\??\')) {
    $value = $value.Substring(4)
  }
  $value = $value.Replace('/', '\')
  try { $full = [IO.Path]::GetFullPath($value) } catch { return $value.TrimEnd([char]'\') }
  return $full.TrimEnd([char]'\')
}

function Test-AiMatchJsonObject {
  param($Value)
  return ($null -ne $Value -and $Value.GetType().FullName -eq 'System.Management.Automation.PSCustomObject')
}

function Get-AiMatchExpectedLocalPackage {
  param(
    [Parameter(Mandatory = $true)][string]$RepoRoot,
    [Parameter(Mandatory = $true)]$Spec
  )
  $repo = ConvertTo-AiMatchNormalizedPath -Path $RepoRoot
  if ($Spec.RelativePath) { $target = Join-Path $repo $Spec.RelativePath } else { $target = $repo }
  $target = ConvertTo-AiMatchNormalizedPath -Path $target
  return [pscustomobject]@{
    Name = $Spec.Name
    Label = $Spec.Label
    Target = $target
    Spec = 'link:' + $target.Replace('\', '/')
  }
}

function Get-AiMatchLocalSourceIssue {
  param([Parameter(Mandatory = $true)]$Expected)
  $manifestPath = Join-Path $Expected.Target 'package.json'
  if (-not [IO.File]::Exists($manifestPath)) {
    return "当前仓库缺少 $($Expected.Label) 的 package.json：$manifestPath（请确认仓库完整解压，并从仓库根目录运行）。"
  }
  try {
    $raw = [IO.File]::ReadAllText($manifestPath, [Text.UTF8Encoding]::new($false))
    $package = $raw | ConvertFrom-Json -ErrorAction Stop
  } catch {
    return "当前仓库的 $($Expected.Label) 无法读取 package.json：$manifestPath。"
  }
  if (-not (Test-AiMatchJsonObject $package)) {
    return "当前仓库的 $($Expected.Label) package.json 不是有效的 JSON 对象：$manifestPath。"
  }
  if ([string]$package.name -ne $Expected.Name) {
    return "当前仓库的 $($Expected.Label) 名称不匹配（应为 $($Expected.Name)）：$manifestPath。"
  }
  $bundle = $package.dsh.bundle
  if ($null -eq $bundle -or $null -eq $bundle.patch) {
    return "当前仓库的 $($Expected.Label) 缺少 dsh.bundle.patch 声明：$manifestPath。"
  }
  $patches = @($bundle.patch)
  foreach ($patch in $patches) {
    if (-not ($patch -is [string]) -or [string]::IsNullOrWhiteSpace($patch)) {
      return "当前仓库的 $($Expected.Label) dsh.bundle.patch 声明无效：$manifestPath。"
    }
    $patchPath = Join-Path $Expected.Target $patch
    if (-not [IO.File]::Exists($patchPath)) {
      return "当前仓库的 $($Expected.Label) 缺少 bundle 补丁文件：$patchPath。"
    }
  }
  return $null
}

function Get-AiMatchProfileInspection {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][string]$ProfileDir,
    [Parameter(Mandatory = $true)][string]$RepoRoot
  )

  $inspection = [pscustomobject]@{
    Status = 'Unusable'
    NeedsRepair = $false
    CanRepair = $false
    ProfileDir = $ProfileDir
    ManifestPath = (Join-Path $ProfileDir 'package.json')
    RepoRoot = (ConvertTo-AiMatchNormalizedPath -Path $RepoRoot)
    LocalPackages = @()
    Bundles = @()
    MissingBundles = @()
    RepairReasons = @()
    IncompleteReasons = @()
    Errors = @()
    Manifest = $null
    Dependencies = $null
  }
  $errors = New-Object System.Collections.Generic.List[string]
  $repairs = New-Object System.Collections.Generic.List[string]
  $incomplete = New-Object System.Collections.Generic.List[string]

  $expectedPackages = @()
  foreach ($spec in $script:AiMatchLocalPackageSpecs) {
    $expected = Get-AiMatchExpectedLocalPackage -RepoRoot $RepoRoot -Spec $spec
    $sourceIssue = Get-AiMatchLocalSourceIssue -Expected $expected
    if ($sourceIssue) { $errors.Add($sourceIssue) }
    $expectedPackages += $expected
  }

  $manifestPath = [string]$inspection.ManifestPath
  if (-not [IO.File]::Exists($manifestPath)) {
    $errors.Add("未找到 profile 的 package.json：$manifestPath。")
  } else {
    $manifest = $null
    try {
      $raw = [IO.File]::ReadAllText($manifestPath, [Text.UTF8Encoding]::new($false))
      $manifest = $raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
      $errors.Add("profile 的 package.json 无法解析为 JSON（可能被截断、编码损坏或仍在写入）：$manifestPath。")
    }
    if ($null -ne $manifest -and -not (Test-AiMatchJsonObject $manifest)) {
      $errors.Add("profile 的 package.json 顶层必须是 JSON 对象：$manifestPath。")
      $manifest = $null
    }

    if ($null -ne $manifest) {
      $inspection.Manifest = $manifest
      $errorsBeforeShape = $errors.Count
      $dependencies = $null
      $dependenciesPresent = @($manifest.PSObject.Properties | Where-Object { $_.Name -ceq 'dependencies' }).Count -gt 0
      if ($dependenciesPresent) {
        $dependencies = $manifest.dependencies
        if (-not (Test-AiMatchJsonObject $dependencies)) {
          $errors.Add('profile 的 dependencies 必须是 JSON 对象；未修改该 profile。')
        }
      }

      if (-not (Test-AiMatchJsonObject $manifest.dsh)) {
        $errors.Add('profile 的 package.json 缺少有效的 dsh.profile.bundles 登记；未修改该 profile。')
      } elseif (-not (Test-AiMatchJsonObject $manifest.dsh.profile)) {
        $errors.Add('profile 的 package.json 缺少有效的 dsh.profile 配置；未修改该 profile。')
      } elseif ($null -eq $manifest.dsh.profile.bundles -or $manifest.dsh.profile.bundles -is [string]) {
        $errors.Add('profile 的 dsh.profile.bundles 必须是包名数组；未修改该 profile。')
      } else {
        $bundles = @($manifest.dsh.profile.bundles)
        foreach ($bundleName in $bundles) {
          if (-not ($bundleName -is [string]) -or [string]::IsNullOrWhiteSpace($bundleName)) {
            $errors.Add('profile 的 dsh.profile.bundles 含非字符串或空白项；未修改该 profile。')
            break
          }
        }
      }

      if ($errors.Count -eq $errorsBeforeShape) {
        $inspection.Dependencies = $dependencies
        $inspection.Bundles = @($bundles)
        $dependencyNames = @()
        if ($null -ne $dependencies) {
          $dependencyNames = @($dependencies.PSObject.Properties | ForEach-Object { $_.Name })
        }

        $localDetails = New-Object System.Collections.Generic.List[object]
    for ($packageIndex = 0; $packageIndex -lt $expectedPackages.Count; $packageIndex++) {
          $expected = $expectedPackages[$packageIndex]
          $linkPath = Join-Path (Join-Path $ProfileDir 'node_modules') $expected.Name
          $dependency = $null
          if ($null -ne $dependencies) {
            $foundDependency = @($dependencies.PSObject.Properties | Where-Object { $_.Name -ceq $expected.Name })
            if ($foundDependency.Count -gt 0) { $dependency = $foundDependency[0] }
          }
          $declared = ($null -ne $dependency)
          $spec = if ($declared) { [string]$dependency.Value } else { '' }
          $specIsLink = $declared -and $spec.StartsWith('link:', [StringComparison]::OrdinalIgnoreCase)
          $specTarget = if ($specIsLink) { ConvertTo-AiMatchNormalizedPath -Path $spec.Substring(5) } else { '' }
          $specTargetsCurrent = $specIsLink -and ($specTarget -ieq $expected.Target)
          $specIsCanonical = $specIsLink -and ($spec -ceq $expected.Spec)

          $entryExists = [IO.Directory]::Exists($linkPath) -or [IO.File]::Exists($linkPath)
          $linkIsReparse = $false
          $linkType = ''
          $linkTarget = ''
          $linkTargetNormalized = ''
          $linkManaged = $false
          if ($entryExists) {
            try {
              $attributes = [IO.File]::GetAttributes($linkPath)
              $linkIsReparse = (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
              $isDirectory = (($attributes -band [IO.FileAttributes]::Directory) -ne 0)
              if ($linkIsReparse) {
                $linkItem = Get-Item -Force -LiteralPath $linkPath -ErrorAction Stop
                $linkType = [string]$linkItem.LinkType
                $firstTarget = @($linkItem.Target) | Select-Object -First 1
                if ($null -ne $firstTarget) { $linkTarget = [string]$firstTarget }
                $linkTargetNormalized = ConvertTo-AiMatchNormalizedPath -Path $linkTarget
                $linkManaged = $isDirectory -and ($linkType -in @('Junction', 'SymbolicLink'))
              }
            } catch {
              $linkManaged = $false
            }
          }
          $linkTargetsCurrent = $linkManaged -and ($linkTargetNormalized -ieq $expected.Target)
          $linkHealthy = $linkTargetsCurrent -and [IO.File]::Exists((Join-Path $linkPath 'package.json'))
          $packageNeedsRepair = $false

          if ($declared -and -not $specIsLink) {
            $errors.Add("$($expected.Label) 在 dependencies 中不是本地 link: 声明（当前为 $spec）；为安全起见不自动替换，未修改该 profile。")
          } elseif ($declared -and -not $specTargetsCurrent) {
            $repairs.Add("$($expected.Label) 的 manifest 依赖仍指向旧/其他位置：$spec")
            $packageNeedsRepair = $true
          } elseif ($declared -and -not $specIsCanonical) {
            $repairs.Add("$($expected.Label) 的 manifest 依赖未使用当前仓库的标准 link: 路径：$spec")
            $packageNeedsRepair = $true
          }

          if ($entryExists -and -not $linkManaged) {
            $errors.Add("$linkPath 不是可安全替换的目录 junction/symlink（可能是普通目录、文件或无法读取的 reparse）；不会删除或覆盖它，未修改该 profile。")
          } elseif ($entryExists -and -not $linkTargetsCurrent) {
            $shownTarget = if ($linkTarget) { $linkTarget } else { '（无法读取目标）' }
            $repairs.Add("$($expected.Label) 的 node_modules 链接指向旧/其他位置：$shownTarget")
            $packageNeedsRepair = $true
          } elseif ($entryExists -and -not $linkHealthy) {
            $errors.Add("$($expected.Label) 的链接目标看起来是当前仓库，但通过链接无法解析 package.json：$linkPath；未修改该 profile。")
          } elseif (-not $entryExists -and $declared) {
            $repairs.Add("$($expected.Label) 的 node_modules 本地链接缺失：$linkPath")
            $packageNeedsRepair = $true
          } elseif ($entryExists -and -not $declared) {
            $repairs.Add("node_modules 中存在未登记的 $($expected.Label) 链接；将按当前仓库补齐登记")
            $packageNeedsRepair = $true
          }

          $localDetails.Add([pscustomobject]@{
            Name = $expected.Name
            Label = $expected.Label
            ExpectedTarget = $expected.Target
            ExpectedSpec = $expected.Spec
            LinkPath = $linkPath
            Declared = $declared
            Spec = $spec
            SpecIsLink = $specIsLink
            SpecTargetsCurrent = $specTargetsCurrent
            SpecIsCanonical = $specIsCanonical
            EntryExists = $entryExists
            LinkIsReparse = $linkIsReparse
            LinkType = $linkType
            LinkTarget = $linkTarget
            LinkManaged = $linkManaged
            LinkTargetsCurrent = $linkTargetsCurrent
            LinkHealthy = $linkHealthy
            LinkMissing = (-not $entryExists)
            NeedsRepair = $packageNeedsRepair
          })
        }
        $inspection.LocalPackages = @($localDetails.ToArray())

        # 已登记 bundle 但缺少依赖条目时，重新 add 同一个依赖不会让 DSH 自动补登记；
        # 对本项目可确定的组件，在安全修复时一并补齐 bundle 选择。
        $qqChannel = '@tencent-connect/dsh-qqbot'
        if (($bundles -notcontains $qqChannel) -and ($dependencyNames -contains $qqChannel)) {
          $repairs.Add("dsh.profile.bundles 缺少已安装的官方 QQ 通道：$qqChannel")
        }
        foreach ($expected in $expectedPackages) {
          if ($bundles -notcontains $expected.Name) {
            # 依赖已存在（或本次已决定重链）时，DSH 再次 add 同依赖不会替它补 bundle；
            # 只有完全没有安装过的本地包才留给 setup 第 4 步正常 add。
            if (($repairs.Count -gt 0) -or ($dependencyNames -contains $expected.Name)) {
              $repairs.Add("dsh.profile.bundles 缺少本地组件：$($expected.Name)")
            } else {
              $incomplete.Add("尚未安装并登记 $($expected.Label)：$($expected.Name)")
            }
          }
        }

        foreach ($expected in $expectedPackages) {
          if ($dependencyNames -notcontains $expected.Name) {
            $incomplete.Add("尚未安装 $($expected.Label)：$($expected.Name)")
          }
        }
        if ($dependencyNames -notcontains $qqChannel) {
          $incomplete.Add("尚未安装官方 QQ 机器人通道：$qqChannel")
        }
        if ($dependencyNames -notcontains '@tencent-connect/qqbot-nodejs') {
          $incomplete.Add('尚未安装官方 QQ REST SDK：@tencent-connect/qqbot-nodejs')
        }
      }
    }
  }

  $inspection.Errors = @($errors.ToArray())
  $inspection.RepairReasons = @($repairs.ToArray())
  $inspection.IncompleteReasons = @($incomplete.ToArray())
  if ($errors.Count -gt 0) {
    $inspection.Status = 'Unusable'
  } elseif ($repairs.Count -gt 0) {
    $inspection.Status = 'Repair'
    $inspection.NeedsRepair = $true
    $inspection.CanRepair = $true
  } elseif ($incomplete.Count -gt 0) {
    $inspection.Status = 'Incomplete'
  } else {
    $inspection.Status = 'Healthy'
  }
  return $inspection
}

function Copy-AiMatchBackupTree {
  param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$DestinationDir,
    [switch]$AtProfileRoot
  )
  if (-not [IO.Directory]::Exists($DestinationDir)) { [void][IO.Directory]::CreateDirectory($DestinationDir) }
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($SourceDir)) {
    $name = [IO.Path]::GetFileName($entry)
    if ($AtProfileRoot -and ($name -in @('node_modules', '.plugin-manager'))) { continue }
    $attributes = [IO.File]::GetAttributes($entry)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
    if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
      Copy-AiMatchBackupTree -SourceDir $entry -DestinationDir (Join-Path $DestinationDir $name)
    } else {
      [IO.File]::Copy($entry, (Join-Path $DestinationDir $name), $true)
    }
  }
}

function Backup-AiMatchProfile {
  param(
    [Parameter(Mandatory = $true)][string]$ProfileDir,
    [Parameter(Mandatory = $true)][string]$DshHome,
    [Parameter(Mandatory = $true)][string]$Profile
  )
  if (-not [IO.Directory]::Exists($ProfileDir)) { throw "无法备份：profile 目录不存在：$ProfileDir" }
  $backupRoot = Join-Path (Join-Path $DshHome 'backups') 'ai-match-agent'
  [void][IO.Directory]::CreateDirectory($backupRoot)
  $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
  $leaf = "$Profile-$stamp"
  $backupDir = Join-Path $backupRoot $leaf
  $suffix = 2
  while ([IO.Directory]::Exists($backupDir) -or [IO.File]::Exists($backupDir)) {
    $backupDir = Join-Path $backupRoot "$leaf-$suffix"
    $suffix++
  }
  try {
    [void][IO.Directory]::CreateDirectory($backupDir)
    Copy-AiMatchBackupTree -SourceDir $ProfileDir -DestinationDir $backupDir -AtProfileRoot
  } catch {
    throw "备份原 profile 失败，未修改任何 profile 文件：$($_.Exception.Message)"
  }
  return $backupDir
}

function Write-AiMatchUtf8Atomic {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Text
  )
  $tmp = "$Path.ai-match-tmp-$([guid]::NewGuid().ToString('N'))"
  [IO.File]::WriteAllText($tmp, $Text, [Text.UTF8Encoding]::new($false))
  try {
    Move-Item -LiteralPath $tmp -Destination $Path -Force -ErrorAction Stop
  } catch {
    if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
    throw
  }
}

function Repair-AiMatchProfile {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)]$Inspection,
    [Parameter(Mandatory = $true)][string]$DshHome,
    [Parameter(Mandatory = $true)][string]$Profile
  )
  if ($Inspection.Status -ne 'Repair' -or -not $Inspection.CanRepair) {
    throw "当前 profile 状态为 $($Inspection.Status)，不需要或不适合自动修复。"
  }
  $backupDir = Backup-AiMatchProfile -ProfileDir $Inspection.ProfileDir -DshHome $DshHome -Profile $Profile
  $manifestPath = [string]$Inspection.ManifestPath
  $manifestWritten = $false
  try {
    $manifest = $Inspection.Manifest
    $dependencies = $Inspection.Dependencies
    if ($null -eq $dependencies) {
      $dependencies = [pscustomobject]@{}
      if (@($manifest.PSObject.Properties | Where-Object { $_.Name -ceq 'dependencies' }).Count -gt 0) {
        $manifest.dependencies = $dependencies
      } else {
        $manifest | Add-Member -MemberType NoteProperty -Name 'dependencies' -Value $dependencies
      }
    }

    foreach ($package in $Inspection.LocalPackages) {
      $property = @($dependencies.PSObject.Properties | Where-Object { $_.Name -ceq $package.Name })
      if ($property.Count -gt 0) {
        $property[0].Value = [string]$package.ExpectedSpec
      } else {
        $dependencies | Add-Member -MemberType NoteProperty -Name $package.Name -Value ([string]$package.ExpectedSpec)
      }
    }

    $bundleList = New-Object System.Collections.ArrayList
    foreach ($existingBundle in @($Inspection.Bundles)) { [void]$bundleList.Add([string]$existingBundle) }
    $requiredBundles = @('@tencent-connect/dsh-qqbot', '@counselor/notification-workflow', '@counselor/agent-preset')
    for ($requiredIndex = 0; $requiredIndex -lt $requiredBundles.Count; $requiredIndex++) {
      $requiredBundle = $requiredBundles[$requiredIndex]
      # 只补齐“本次修复会保证其依赖存在”的 bundle；未安装的 QQ 通道仍交给 setup 第 4 步。
      $dependencyExists = $false
      if ($requiredBundle -eq '@tencent-connect/dsh-qqbot') {
        $dependencyExists = (@($dependencies.PSObject.Properties | Where-Object { $_.Name -ceq $requiredBundle }).Count -gt 0)
      } else {
        $dependencyExists = $true
      }
      if ($dependencyExists -and $bundleList -notcontains $requiredBundle) {
        # 不移动已有 bundle；若后面的本项目 bundle 已存在，就插到它前面以保持安装顺序。
        $insertAt = $bundleList.Count
        for ($laterIndex = $requiredIndex + 1; $laterIndex -lt $requiredBundles.Count; $laterIndex++) {
          $existingLater = $bundleList.IndexOf($requiredBundles[$laterIndex])
          if ($existingLater -ge 0 -and $existingLater -lt $insertAt) { $insertAt = $existingLater }
        }
        $bundleList.Insert($insertAt, $requiredBundle)
      }
    }
    $manifest.dsh.profile.bundles = @($bundleList.ToArray())
    $json = ($manifest | ConvertTo-Json -Depth 20) + "`n"
    Write-AiMatchUtf8Atomic -Path $manifestPath -Text $json
    $manifestWritten = $true

    foreach ($package in $Inspection.LocalPackages) {
      if ($package.LinkHealthy) { continue }
      $linkPath = [string]$package.LinkPath
      if ($package.EntryExists) {
        $attributes = [IO.File]::GetAttributes($linkPath)
        if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
          [IO.Directory]::Delete($linkPath, $false)
        } else {
          throw "$linkPath 不是目录链接，无法安全替换。"
        }
      }
      $parent = Split-Path -Parent $linkPath
      if (-not [IO.Directory]::Exists($parent)) { [void][IO.Directory]::CreateDirectory($parent) }
      [void](New-Item -ItemType Junction -Path $linkPath -Target $package.ExpectedTarget -ErrorAction Stop)
    }

    $after = Get-AiMatchProfileInspection -ProfileDir $Inspection.ProfileDir -RepoRoot $Inspection.RepoRoot
    if ($after.Status -eq 'Unusable' -or $after.Status -eq 'Repair' -or $after.NeedsRepair) {
      $detail = (@($after.Errors) + @($after.RepairReasons)) -join '；'
      throw "修复后的自检未通过：$detail"
    }
    return [pscustomobject]@{
      Repaired = $true
      BackupDir = $backupDir
      InspectionBefore = $Inspection
      InspectionAfter = $after
    }
  } catch {
    if ($manifestWritten) {
      try {
        $originalManifest = Join-Path $backupDir 'package.json'
        if ([IO.File]::Exists($originalManifest)) { [IO.File]::Copy($originalManifest, $manifestPath, $true) }
      } catch { }
    }
    throw "自动修复未完成：$($_.Exception.Message) 原 profile 备份位于：$backupDir"
  }
}
