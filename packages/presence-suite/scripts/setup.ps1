[CmdletBinding()]
param(
  [string]$Package = '',
  [string]$LocalAppData = $env:LOCALAPPDATA,
  [switch]$Check,
  [switch]$DryRun,
  [switch]$SkipRegistry
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$script:FailureCount = 0
$script:ExpectedNodeSha256 = '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623'

function Write-Step {
  param([string]$Status, [string]$Name, [string]$Detail)
  if ($Status -eq 'FAIL') { $script:FailureCount += 1 }
  Write-Output ("{0}  {1}  {2}" -f $Status, $Name, $Detail)
}

function Read-JsonFile {
  param([string]$Path)
  return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Combine-Relative {
  param([string]$Base, [string]$Relative)
  $full = $Base
  foreach ($part in ($Relative -split '[\\/]')) { $full = [IO.Path]::Combine($full, $part) }
  return $full
}

function Get-PackageSlug {
  param([string]$Name)
  return ($Name.ToLowerInvariant() -replace '[^a-z0-9]+', '-' -replace '^-+|-+$', '')
}

function Get-RuntimeClosure {
  param([string]$PackageDir, [string[]]$Roots, [string[]]$Exclude = @())
  $excluded = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($rel in $Exclude) { [void]$excluded.Add($rel.Replace('\', '/')) }
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $queue = New-Object 'System.Collections.Generic.Queue[string]'
  foreach ($rel in $Roots) {
    if ($excluded.Contains($rel)) { continue }
    if (-not (Test-Path -LiteralPath (Combine-Relative $PackageDir $rel) -PathType Leaf)) { continue }
    if ($seen.Add($rel)) { $queue.Enqueue($rel) }
  }
  $base = [IO.Path]::GetFullPath($PackageDir)
  while ($queue.Count -gt 0) {
    $rel = $queue.Dequeue()
    if ($rel -notmatch '\.(mjs|js|cjs)$') { continue }
    $source = Combine-Relative $PackageDir $rel
    $text = [IO.File]::ReadAllText($source)
    $dir = [IO.Path]::GetDirectoryName($source)
    foreach ($match in [regex]::Matches($text, '(?:from|import)\s*\(?\s*[''"](\.[^''"]+)[''"]')) {
      $target = [IO.Path]::GetFullPath([IO.Path]::Combine($dir, $match.Groups[1].Value))
      if (-not $target.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { continue }
      if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
        throw "missing local module import '$($match.Groups[1].Value)' in $rel (expected $target)"
      }
      $relative = $target.Substring($base.Length + 1).Replace('\', '/')
      if ($excluded.Contains($relative)) { continue }
      if ($seen.Add($relative)) { $queue.Enqueue($relative) }
    }
  }
  return @($seen)
}

function Write-TextFile {
  param([string]$Path, [string]$Text)
  [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-NodeVersion {
  param([string]$Exe)
  if ([string]::IsNullOrEmpty($Exe) -or -not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $null }
  try {
    $raw = & $Exe '-v' 2>$null
    $text = (($raw | Out-String) -split "`r?`n")[0].Trim()
    if ($text -match '^v(\d+)\.(\d+)\.(\d+)') {
      return @{ Path = $Exe; Major = [int]$Matches[1]; Version = $Matches[0] }
    }
  } catch {
    return $null
  }
  return $null
}

function Get-ExtensionId {
  param([string]$ManifestPath)
  $manifest = Read-JsonFile $ManifestPath
  if (-not $manifest.PSObject.Properties['key'] -or [string]::IsNullOrWhiteSpace([string]$manifest.key)) {
    throw "manifest has no key: $ManifestPath"
  }
  $der = [Convert]::FromBase64String([string]$manifest.key)
  if ($der.Length -eq 0) { throw "manifest key is not valid base64: $ManifestPath" }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash($der) } finally { $sha.Dispose() }
  $builder = New-Object System.Text.StringBuilder 32
  for ($i = 0; $i -lt 16; $i += 1) {
    [void]$builder.Append([char](97 + ($digest[$i] -shr 4)))
    [void]$builder.Append([char](97 + ($digest[$i] -band 15)))
  }
  return $builder.ToString()
}

function Get-Sha256Lower {
  param([string]$Path)
  $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash($stream) } finally { $sha.Dispose(); $stream.Dispose() }
  return ([BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant())
}

function Get-PeMachine {
  param([string]$Path)
  $stream = [IO.File]::OpenRead($Path)
  try {
    $bytes = New-Object byte[] 4
    if ($stream.Read($bytes, 0, 2) -ne 2 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { return 0 }
    [void]$stream.Seek(0x3C, [IO.SeekOrigin]::Begin)
    if ($stream.Read($bytes, 0, 4) -ne 4) { return 0 }
    $offset = [BitConverter]::ToInt32($bytes, 0)
    if ($offset -lt 0 -or $offset -ge ($stream.Length - 6)) { return 0 }
    [void]$stream.Seek($offset + 4, [IO.SeekOrigin]::Begin)
    if ($stream.Read($bytes, 0, 2) -ne 2) { return 0 }
    return [BitConverter]::ToUInt16($bytes, 0)
  } finally { $stream.Dispose() }
}

function Get-NodeBundle {
  param([string]$PackageDir)
  $search = $PackageDir
  for ($depth = 0; $depth -lt 4; $depth += 1) {
    $candidate = [IO.Path]::Combine($search, 'runtime', 'node.exe')
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      if (-not [Environment]::Is64BitOperatingSystem) { throw 'bundled Node is win-x64 but this operating system is not 64-bit' }
      $machine = Get-PeMachine $candidate
      if ($machine -ne 0x8664) { throw ("bundled node.exe is not win-x64 (machine 0x{0:X4}): {1}" -f $machine, $candidate) }
      $actual = Get-Sha256Lower $candidate
      if ($actual -ne $script:ExpectedNodeSha256) {
        throw "SHA256 mismatch for bundled node.exe (expected $script:ExpectedNodeSha256, got $actual): $candidate"
      }
      return @{ Path = $candidate; Sha256 = $actual }
    }
    $next = [IO.Path]::GetDirectoryName($search)
    if ([string]::IsNullOrEmpty($next) -or $next -eq $search) { break }
    $search = $next
  }
  return $null
}

function Install-PortableNode {
  param([string]$Source, [string]$Target, [string]$SourceSha256, [string]$Root)
  if ($SourceSha256 -ne $script:ExpectedNodeSha256) {
    throw "SHA256 mismatch for bundled node.exe (expected $script:ExpectedNodeSha256, got $SourceSha256): $Source"
  }
  if (-not (Test-ChildPath $Target $Root)) { throw "installed runtime path escapes LocalAppData: $Target" }
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  $rootReal = $rootFull
  try { $rootReal = (Resolve-Path -LiteralPath $rootFull -ErrorAction Stop).Path.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) } catch { }
  $relative = [IO.Path]::GetFullPath($Target).Substring($rootFull.Length + 1)
  $cursor = $rootReal
  foreach ($segment in ($relative -split '[\\/]')) {
    $cursor = [IO.Path]::Combine($cursor, $segment)
    $item = Get-Item -LiteralPath $cursor -Force -ErrorAction SilentlyContinue
    if (-not $item) { break }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "installed runtime uses a reparse point: $cursor" }
    $real = (Resolve-Path -LiteralPath $cursor -ErrorAction Stop).Path
    if (-not $real.StartsWith($rootReal + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
      throw "installed runtime escapes LocalAppData via realpath: $cursor -> $real"
    }
  }
  $existing = Get-Item -LiteralPath $Target -Force -ErrorAction SilentlyContinue
  if ($existing -and -not $existing.PSIsContainer -and (Get-Sha256Lower $Target) -eq $script:ExpectedNodeSha256) {
    return $false
  }
  $destDir = [IO.Path]::GetDirectoryName($Target)
  if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
  Copy-Item -LiteralPath $Source -Destination $Target -Force
  if ((Get-Sha256Lower $Target) -ne $script:ExpectedNodeSha256) { throw "copied node.exe failed hash readback: $Target" }
  return $true
}

function Assert-SafeSegment {
  param([string]$Value, [string]$Label)
  if ([string]::IsNullOrWhiteSpace($Value)) { throw "$Label is empty" }
  if ($Value -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw "invalid $Label '$Value'" }
  if ($Value.EndsWith('.')) { throw "invalid $Label '$Value'" }
  if ($Value -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$') { throw "reserved $Label '$Value'" }
}

function Test-ChildPath {
  param([string]$Path, [string]$Root)
  $full = [IO.Path]::GetFullPath($Path)
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
  return $full.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Get-FileHashLower {
  param([string]$Path)
  return (Get-Sha256Lower -Path $Path)
}

function Invoke-ExtensionResolver {
  param(
    [string]$Node,
    [string]$Code,
    [string]$Resolver,
    [string]$Mode,
    [string]$PackageDir,
    [string]$Destination,
    [string]$PackageName,
    [string]$DirectoryName
  )
  $errorFile = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'setup-resolver-' + [Guid]::NewGuid().ToString('N') + '.err')
  $errLines = @()
  $raw = $null
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $raw = $Code | & $Node '--input-type=module' '-' $Resolver $Mode $PackageDir $Destination $PackageName $DirectoryName 2>$errorFile
    $exit = $LASTEXITCODE
    if (Test-Path -LiteralPath $errorFile -PathType Leaf) {
      $errLines = @(Get-Content -LiteralPath $errorFile -ErrorAction SilentlyContinue)
    }
  } finally {
    $ErrorActionPreference = $previousPreference
    if (Test-Path -LiteralPath $errorFile -PathType Leaf) { Remove-Item -LiteralPath $errorFile -Force -ErrorAction SilentlyContinue }
  }
  $lines = @($raw | ForEach-Object { [string]$_ })
  $jsonLine = $lines | Where-Object { $_.TrimStart().StartsWith('{') } | Select-Object -Last 1
  $data = $null
  if ($jsonLine) { try { $data = $jsonLine | ConvertFrom-Json } catch { $data = $null } }
  $message = $errLines | Where-Object { $_ -match '^(?:[A-Za-z]*Error|Error): ' } | Select-Object -First 1
  if ([string]::IsNullOrWhiteSpace($message)) {
    $message = $errLines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Last 1
  }
  return @{ ExitCode = $exit; Data = $data; Message = ((("$message") | Out-String).Trim()) }
}

try {
  if ([string]::IsNullOrWhiteSpace($LocalAppData)) { throw 'LOCALAPPDATA is not set; pass -LocalAppData <path>' }

  $scriptRoot = $PSScriptRoot
  $parent = [IO.Path]::GetDirectoryName($scriptRoot)
  $localAppData = [IO.Path]::GetFullPath($LocalAppData)
  $parentManifestPath = [IO.Path]::Combine($parent, 'manifest.json')
  $parentPackagePath = [IO.Path]::Combine($parent, 'package.json')
  $autoPackage = ''
  if (Test-Path -LiteralPath $parentManifestPath -PathType Leaf) {
    if (Test-Path -LiteralPath $parentPackagePath -PathType Leaf) {
      $parentPackage = Read-JsonFile $parentPackagePath
      if ($parentPackage.PSObject.Properties['name'] -and -not [string]::IsNullOrWhiteSpace([string]$parentPackage.name)) {
        $autoPackage = [string]$parentPackage.name
      }
    }
    if ([string]::IsNullOrWhiteSpace($autoPackage)) {
      $parentManifest = Read-JsonFile $parentManifestPath
      $autoPackage = Get-PackageSlug ([string]$parentManifest.name)
    }
  }
  if ([string]::IsNullOrWhiteSpace($Package)) {
    if ([string]::IsNullOrWhiteSpace($autoPackage)) {
      throw 'cannot detect a package next to setup.ps1; run from an unzipped release folder or pass -Package <name>'
    }
    $Package = $autoPackage
  }
  Assert-SafeSegment $Package 'package name'

  $pkgDir = ''
  if ($autoPackage -eq $Package) {
    $pkgDir = $parent
  } else {
    $candidate = [IO.Path]::Combine($parent, 'packages', $Package)
    if (Test-Path -LiteralPath ([IO.Path]::Combine($candidate, 'package.json'))) { $pkgDir = $candidate }
  }
  if ([string]::IsNullOrEmpty($pkgDir)) { throw "cannot find package '$Package' under $parent" }
  $packageJsonPath = [IO.Path]::Combine($pkgDir, 'package.json')
  $extensionManifestPath = [IO.Path]::Combine($pkgDir, 'manifest.json')
  if (-not (Test-Path -LiteralPath $extensionManifestPath -PathType Leaf)) { throw "missing $extensionManifestPath" }

  $packageInfo = $null
  if (Test-Path -LiteralPath $packageJsonPath -PathType Leaf) { $packageInfo = Read-JsonFile $packageJsonPath }
  $extensionManifest = Read-JsonFile $extensionManifestPath
  $installDirName = $Package
  if ($packageInfo -and $packageInfo.PSObject.Properties['name'] -and -not [string]::IsNullOrWhiteSpace([string]$packageInfo.name)) {
    $installDirName = [string]$packageInfo.name
  }
  if ($installDirName -eq 'presence-suite') { $installDirName = 'presence_suite' }
  Assert-SafeSegment $installDirName 'install dir name'
  $extensionDirName = $installDirName + '-extension'
  Assert-SafeSegment $extensionDirName 'extension dir name'

  $hostName = 'com.nathwn12.' + ($installDirName -replace '-', '_')
  $description = [string]$extensionManifest.name + ' native messaging host'
  $installDir = [IO.Path]::Combine($localAppData, $installDirName)
  $portableNode = [IO.Path]::Combine($localAppData, 'presence-hosts', 'node.exe')
  $cmdPath = [IO.Path]::Combine($installDir, 'host.cmd')
  $hostManifestPath = [IO.Path]::Combine($installDir, 'host-manifest.json')
  $extensionDir = [IO.Path]::Combine($localAppData, $extensionDirName)
  if (-not (Test-ChildPath $installDir $localAppData)) { throw "install dir escapes LocalAppData: $installDir" }
  if (-not (Test-ChildPath $extensionDir $localAppData)) { throw "extension dir escapes LocalAppData: $extensionDir" }
  if ($extensionDir -eq $installDir -or (Test-ChildPath $extensionDir $installDir)) {
    throw "extension dir must live outside the host dir: $extensionDir"
  }
  $extensionId = Get-ExtensionId $extensionManifestPath

  $resolverPath = [IO.Path]::Combine($scriptRoot, 'install-extension.mjs')
  if (-not (Test-Path -LiteralPath $resolverPath -PathType Leaf)) {
    $search = $scriptRoot
    for ($depth = 0; $depth -lt 4; $depth += 1) {
      foreach ($candidate in @(
        [IO.Path]::Combine($search, 'install-extension.mjs'),
        [IO.Path]::Combine($search, 'scripts', 'install-extension.mjs')
      )) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $resolverPath = $candidate; break }
      }
      if (Test-Path -LiteralPath $resolverPath -PathType Leaf) { break }
      $next = [IO.Path]::GetDirectoryName($search)
      if ([string]::IsNullOrEmpty($next) -or $next -eq $search) { break }
      $search = $next
    }
  }
  if (-not (Test-Path -LiteralPath $resolverPath -PathType Leaf)) {
    throw 'cannot find install-extension.mjs next to setup.ps1 or in a repository scripts folder; unzip the release folder intact'
  }
  if (-not (Select-String -LiteralPath $resolverPath -Pattern 'export function resolvePayload' -SimpleMatch -Quiet)) {
    throw "not the expected installer module: $resolverPath"
  }

  $payloadRoots = @(
    'native/host.mjs',
    'config.js',
    'bridge-status.js'
  )
  foreach ($rel in $payloadRoots) {
    $source = Combine-Relative $pkgDir $rel
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "missing host payload $source" }
  }
  $payload = @(Get-RuntimeClosure -PackageDir $pkgDir -Roots $payloadRoots -Exclude @('native/selftest.mjs') | Sort-Object)
  if ($payload.Count -eq 0) { throw "host payload resolved to no files under $pkgDir" }

  Write-Step 'PASS' 'package' "$Package ($pkgDir)"
  Write-Step 'PASS' 'manifest key' $extensionId

  $nodeBundle = $null
  try {
    $nodeBundle = Get-NodeBundle -PackageDir $pkgDir
  } catch {
    Write-Step 'FAIL' 'node bundle' $_.Exception.Message
    exit 1
  }
  if (-not $nodeBundle) {
    Write-Step 'FAIL' 'node bundle' "no bundled runtime/node.exe under $pkgDir or its parents; unzip the release folder intact"
    exit 1
  }
  $nodeSource = $nodeBundle.Path
  $bundled = Get-NodeVersion $nodeSource
  if (-not $bundled -or $bundled.Major -lt 22) {
    Write-Step 'FAIL' 'node bundle' "bundled node.exe is not Node 22+ ($nodeSource)"
    exit 1
  }
  $bundled.Sha256 = $nodeBundle.Sha256
  $nodePath = $nodeSource
  $nodeReady = $true
  if ($Check) {
    Write-Step 'PASS' 'node bundle' "$($bundled.Version) ($nodeSource)"
    $installedItem = Get-Item -LiteralPath $portableNode -Force -ErrorAction SilentlyContinue
    if (-not (Test-ChildPath $portableNode $localAppData)) {
      Write-Step 'FAIL' 'node installed' "installed runtime path escapes LocalAppData: $portableNode"
    } elseif (-not $installedItem -or $installedItem.PSIsContainer -or (($installedItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
      Write-Step 'FAIL' 'node installed' "missing or unsafe installed runtime: $portableNode"
    } else {
      $installedHash = Get-Sha256Lower $portableNode
      if ($installedHash -ne $script:ExpectedNodeSha256) {
        Write-Step 'FAIL' 'node installed' "SHA256 mismatch for installed node.exe (expected $script:ExpectedNodeSha256, got $installedHash): $portableNode"
      } else {
        Write-Step 'PASS' 'node installed' "$($bundled.Version) ($portableNode)"
      }
    }
  } elseif ($DryRun) {
    Write-Step 'PLAN' 'node bundle' "copy $nodeSource -> $portableNode"
  } else {
    try {
      Install-PortableNode -Source $nodeSource -Target $portableNode -SourceSha256 $bundled.Sha256 -Root $localAppData | Out-Null
      $nodePath = $portableNode
      Write-Step 'PASS' 'node portable' "$($bundled.Version) ($nodePath)"
    } catch {
      Write-Step 'FAIL' 'node' "portable Node install failed: $($_.Exception.Message)"
      exit 1
    }
  }

  $resolverCode = @'
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [modulePath, mode, packageDir, destination, packageName, directoryName] = process.argv.slice(2);

const hash = async (target) => createHash('sha256').update(await readFile(target)).digest('hex');
const isFile = async (target) => {
  try { return (await stat(target)).isFile(); } catch { return false; }
};

const { resolvePayload } = await import(pathToFileURL(modulePath).href);
const files = resolvePayload(packageDir);
if (!Array.isArray(files) || !files.includes('manifest.json')) {
  throw new Error('resolver did not return manifest.json');
}
const statePath = path.join(destination, '.install-state.json');
const readState = async () => {
  try { return JSON.parse(await readFile(statePath, 'utf8')); } catch { return null; }
};
const state = await readState();
const owned = Boolean(state && state.format === 1 && state.package === packageName && state.installDir === directoryName);

if (mode === 'preflight') {
  process.stdout.write(`${JSON.stringify({ ok: true, files: files.length })}\n`);
  process.exit(0);
}

if (mode === 'check') {
  const checks = [];
  checks.push({ name: 'install record', ok: owned, detail: owned ? statePath : `missing or foreign ${statePath}` });
  const manifestHash = await hash(path.join(packageDir, 'manifest.json'));
  if (owned) checks.push({ name: 'manifest hash', ok: state.manifestHash === manifestHash, detail: manifestHash.slice(0, 12) });
  const recorded = owned && state.files && typeof state.files === 'object' ? state.files : {};
  for (const rel of files) {
    const sourceHash = await hash(path.join(packageDir, ...rel.split('/')));
    const target = path.join(destination, ...rel.split('/'));
    const present = await isFile(target);
    const ok = present && (await hash(target)) === sourceHash && recorded[rel] === sourceHash;
    checks.push({
      name: `payload ${rel}`,
      ok,
      detail: ok ? sourceHash.slice(0, 12) : (present ? 'hash mismatch' : `missing ${target}`),
    });
  }
  if (owned) {
    const walk = async (dir, base, out) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, base, out);
        else out.push(path.relative(base, full).split(path.sep).join('/'));
      }
      return out;
    };
    for (const rel of await walk(destination, destination, [])) {
      if (rel === '.install-state.json' || Object.hasOwn(recorded, rel)) continue;
      checks.push({ name: `extra file ${rel}`, ok: false, detail: path.join(destination, ...rel.split('/')) });
    }
  }
  process.stdout.write(`${JSON.stringify({ ok: checks.every((check) => check.ok), files: files.length, checks })}\n`);
  process.exit(0);
}

if (mode !== 'install') throw new Error(`unknown mode: ${mode}`);

let present = false;
try { present = (await stat(destination)).isDirectory(); } catch { present = false; }
if (present && !owned) {
  throw new Error(`refusing to replace ${destination}: no install record for ${packageName}`);
}
if (present) await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });

const record = { format: 1, package: packageName, installDir: directoryName, manifestHash: '', files: {} };
for (const rel of files) {
  const source = path.join(packageDir, ...rel.split('/'));
  const target = path.join(destination, ...rel.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  record.files[rel] = await hash(source);
}
record.manifestHash = await hash(path.join(packageDir, 'manifest.json'));
await writeFile(statePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({ ok: true, files: files.length })}\n`);
'@

  $extensionCount = 0
  if ($Check) {
    if (-not $nodeReady) {
      Write-Step 'FAIL' 'extension payload' "cannot verify $extensionDir without Node 22+"
    } else {
      $result = Invoke-ExtensionResolver -Node $nodePath -Code $resolverCode -Resolver $resolverPath -Mode 'check' -PackageDir $pkgDir -Destination $extensionDir -PackageName $Package -DirectoryName $extensionDirName
      if ($result.ExitCode -ne 0 -or -not $result.Data) {
        $detail = $result.Message
        if ([string]::IsNullOrWhiteSpace($detail)) { $detail = "resolver exited $($result.ExitCode)" }
        Write-Step 'FAIL' 'extension payload' $detail
      } elseif ($result.Data.ok -eq $true) {
        Write-Step 'PASS' 'extension payload' "$extensionDir ($($result.Data.files) files)"
      } else {
        $failed = @($result.Data.checks | Where-Object { -not $_.ok } | ForEach-Object { "$($_.name): $($_.detail)" })
        $failedCount = $failed.Count
        if ($failedCount -gt 3) { $failed = @($failed[0..2]) + "($($failedCount - 3) more)" }
        Write-Step 'FAIL' 'extension payload' ($failed -join '; ')
      }
    }
  } elseif ($DryRun) {
    if (-not $nodeReady) {
      Write-Step 'PLAN' 'extension payload' "$extensionDir (node 22+ required to validate the payload)"
    } else {
      $preflight = Invoke-ExtensionResolver -Node $nodePath -Code $resolverCode -Resolver $resolverPath -Mode 'preflight' -PackageDir $pkgDir -Destination $extensionDir -PackageName $Package -DirectoryName $extensionDirName
      if ($preflight.ExitCode -eq 0 -and $preflight.Data -and $preflight.Data.ok -eq $true) {
        $extensionCount = [int]$preflight.Data.files
        Write-Step 'PLAN' 'extension payload' "$extensionDir (would copy $extensionCount files)"
      } else {
        $detail = $preflight.Message
        if ([string]::IsNullOrWhiteSpace($detail)) { $detail = "resolver exited $($preflight.ExitCode)" }
        Write-Step 'FAIL' 'extension payload' $detail
      }
    }
  } else {
    $result = Invoke-ExtensionResolver -Node $nodePath -Code $resolverCode -Resolver $resolverPath -Mode 'install' -PackageDir $pkgDir -Destination $extensionDir -PackageName $Package -DirectoryName $extensionDirName
    if ($result.ExitCode -ne 0 -or -not $result.Data -or $result.Data.ok -ne $true) {
      $detail = $result.Message
      if ([string]::IsNullOrWhiteSpace($detail)) { $detail = "resolver exited $($result.ExitCode)" }
      Write-Step 'FAIL' 'extension payload' $detail
      exit 1
    }
    Write-Step 'PASS' 'extension payload' "$extensionDir ($($result.Data.files) files)"
  }

  foreach ($rel in $payload) {
    $source = Combine-Relative $pkgDir $rel
    $destination = Combine-Relative $installDir $rel
    if ($Check) {
      if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
        Write-Step 'FAIL' "payload $rel" "missing $destination"
      } elseif ((Get-FileHashLower $source) -ne (Get-FileHashLower $destination)) {
        Write-Step 'FAIL' "payload $rel" "hash mismatch $destination"
      } else {
        Write-Step 'PASS' "payload $rel" $destination
      }
    } elseif ($DryRun) {
      Write-Step 'PLAN' "payload $rel" "$source -> $destination"
    } else {
      $destDir = [IO.Path]::GetDirectoryName($destination)
      if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
      Copy-Item -LiteralPath $source -Destination $destination -Force
      Write-Step 'PASS' "payload $rel" $destination
    }
  }

  $hostPackagePath = [IO.Path]::Combine($installDir, 'package.json')
  $hostPackageBody = '{"type":"module"}'
  if ($Check) {
    $ok = $false
    if (Test-Path -LiteralPath $hostPackagePath -PathType Leaf) {
      $ok = ([IO.File]::ReadAllText($hostPackagePath).Trim() -eq $hostPackageBody)
    }
    if ($ok) {
      Write-Step 'PASS' 'host package.json' $hostPackagePath
    } else {
      Write-Step 'FAIL' 'host package.json' "missing or unexpected content: $hostPackagePath"
    }
  } elseif ($DryRun) {
    Write-Step 'PLAN' 'host package.json' "$hostPackagePath (would write $hostPackageBody)"
  } else {
    Write-TextFile $hostPackagePath $hostPackageBody
    Write-Step 'PASS' 'host package.json' $hostPackagePath
  }

  $nodeLauncher = '"%~dp0..\presence-hosts\node.exe"'
  $cmdLine = $nodeLauncher + ' "%~dp0native\host.mjs" %*'
  $cmdContent = ((@('@echo off', "rem Chrome native messaging host for $installDirName", 'set "NODE_OPTIONS="', $cmdLine) -join "`r`n") + "`r`n")
  if ($Check) {
    $ok = $false
    $detail = "missing $cmdPath"
    if (Test-Path -LiteralPath $cmdPath -PathType Leaf) {
      $content = [IO.File]::ReadAllText($cmdPath)
      if ([regex]::IsMatch($content, '[^\x00-\x7F]')) {
        $detail = 'launcher is not ASCII-only'
      } elseif (-not $content.Contains($nodeLauncher)) {
        $detail = "launcher Node is not the pinned portable runtime: $nodeLauncher"
      } elseif ([regex]::IsMatch($content, '[A-Za-z]:[\\/]')) {
        $detail = 'launcher names an absolute path'
      } elseif (-not $content.Contains('%~dp0native\host.mjs')) {
        $detail = 'launcher does not resolve native\host.mjs from its own folder'
      } else {
        $installedItem = Get-Item -LiteralPath $portableNode -Force -ErrorAction SilentlyContinue
        if (-not (Test-ChildPath $portableNode $localAppData) -or -not $installedItem -or $installedItem.PSIsContainer -or (($installedItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
          $detail = "missing or unsafe installed runtime: $portableNode"
        } else {
          $installedHash = Get-Sha256Lower $portableNode
          if ($installedHash -ne $script:ExpectedNodeSha256) {
            $detail = "launcher Node sha256 mismatch: $portableNode"
          } else {
            $installedNode = Get-NodeVersion $portableNode
            if (-not $installedNode -or $installedNode.Major -lt 22) {
              $detail = "launcher Node is missing or older than 22: $portableNode"
            } else {
              $ok = $true
              $detail = "$($installedNode.Version) ($portableNode)"
            }
          }
        }
      }
    }
    if ($ok) {
      Write-Step 'PASS' 'host.cmd' $detail
    } else {
      Write-Step 'FAIL' 'host.cmd' $detail
    }
  } elseif ($DryRun) {
    Write-Step 'PLAN' 'host.cmd' "$cmdPath (would launch $nodeLauncher)"
  } else {
    Write-TextFile $cmdPath $cmdContent
    if ([IO.File]::ReadAllText($cmdPath) -ne $cmdContent) {
      Write-Step 'FAIL' 'host.cmd' "readback mismatch $cmdPath"
    } else {
      Write-Step 'PASS' 'host.cmd' $cmdPath
    }
  }

  $allowedOrigins = [object[]]@("chrome-extension://$extensionId/")
  $hostManifestBody = [ordered]@{
    name = $hostName
    description = $description
    path = $cmdPath
    type = 'stdio'
    allowed_origins = $allowedOrigins
  }
  $hostManifestJson = (ConvertTo-Json -InputObject $hostManifestBody -Depth 4) + "`n"
  if ($Check) {
    $ok = $false
    $detail = "missing $hostManifestPath"
    if (Test-Path -LiteralPath $hostManifestPath -PathType Leaf) {
      try {
        $written = Read-JsonFile $hostManifestPath
        if ($written.name -ne $hostName) {
          $detail = "name=$($written.name)"
        } elseif ($written.type -ne 'stdio') {
          $detail = "type=$($written.type)"
        } elseif ($written.path -ne $cmdPath) {
          $detail = "path=$($written.path)"
        } elseif (-not (@($written.allowed_origins) -contains $allowedOrigins[0])) {
          $detail = "allowed_origins=$(@($written.allowed_origins) -join ',')"
        } else {
          $ok = $true
          $detail = $hostManifestPath
        }
      } catch {
        $detail = $_.Exception.Message
      }
    }
    if ($ok) {
      Write-Step 'PASS' 'host-manifest.json' $detail
    } else {
      Write-Step 'FAIL' 'host-manifest.json' $detail
    }
  } elseif ($DryRun) {
    Write-Step 'PLAN' 'host-manifest.json' "$hostManifestPath (would allow $($allowedOrigins[0]))"
  } else {
    Write-TextFile $hostManifestPath $hostManifestJson
    $written = Read-JsonFile $hostManifestPath
    $valid = ($written.name -eq $hostName -and $written.type -eq 'stdio' -and $written.path -eq $cmdPath -and @($written.allowed_origins) -contains $allowedOrigins[0])
    if ($valid) {
      Write-Step 'PASS' 'host-manifest.json' $hostManifestPath
    } else {
      Write-Step 'FAIL' 'host-manifest.json' "readback mismatch $hostManifestPath"
    }
  }

  $registryRoots = @(
    @{ Label = 'Chrome'; Key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts' },
    @{ Label = 'Edge'; Key = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts' },
    @{ Label = 'Brave'; Key = 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts' }
  )
  foreach ($root in $registryRoots) {
    $key = $root.Key + '\' + $hostName
    if ($SkipRegistry) {
      Write-Step 'SKIP' "register $($root.Label)" "$key (-SkipRegistry)"
    } elseif ($Check) {
      $value = $null
      try { $value = [string](Get-Item -Path $key -ErrorAction Stop).GetValue('') } catch { $value = $null }
      if ($value -eq $hostManifestPath) {
        Write-Step 'PASS' "register $($root.Label)" $key
      } else {
        Write-Step 'FAIL' "register $($root.Label)" "default value is '$value'"
      }
    } elseif ($DryRun) {
      Write-Step 'PLAN' "register $($root.Label)" "$key (default = $hostManifestPath)"
    } else {
      try {
        New-Item -Path $key -Force -ErrorAction Stop | Out-Null
        Set-Item -Path $key -Value $hostManifestPath -ErrorAction Stop
        $value = [string](Get-Item -Path $key -ErrorAction Stop).GetValue('')
        if ($value -ne $hostManifestPath) { throw "readback is $value" }
        Write-Step 'PASS' "register $($root.Label)" $key
      } catch {
        Write-Step 'FAIL' "register $($root.Label)" $_.Exception.Message
      }
    }
  }

  if ($script:FailureCount -gt 0) { exit 1 }
  if (-not $Check -and -not $DryRun) {
    Write-Output "Load unpacked: $extensionDir"
  }
  exit 0
} catch {
  Write-Step 'FAIL' 'setup' $_.Exception.Message
  exit 1
}
