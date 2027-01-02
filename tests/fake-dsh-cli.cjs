#!/usr/bin/env node
// Offline stand-in for the npx -> @deepseek-ai/dsh CLI used only by tests/profile.ps1.
// It mimics profile initialization and `plugin add` manifest/junction side effects;
// it never downloads packages, contacts a registry, starts DSH, or touches QQ.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

let args = process.argv.slice(2);
const logFile = process.env.AI_MATCH_FAKE_DSH_LOG;
function note(argv) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ argv }) + '\n', 'utf8');
}
function fail(message, code = 1) {
  process.stderr.write(message + '\n');
  process.exit(code);
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
function profileDirFor(name) {
  return path.join(process.env.DSH_HOME, 'profiles', name);
}
function initializeProfile(dir, profileName) {
  fs.mkdirSync(dir, { recursive: true });
  const manifestPath = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    writeJson(manifestPath, {
      name: `dsh-profile-${profileName}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    });
  }
  const patch = path.join(dir, 'cordis.patch.yml');
  if (!fs.existsSync(patch)) fs.writeFileSync(patch, '# fake isolated profile patch\n[]\n', 'utf8');
  const workspace = path.join(dir, 'pnpm-workspace.yaml');
  if (!fs.existsSync(workspace)) fs.writeFileSync(workspace, 'packages:\n  - .\n', 'utf8');
}

note(args);
if (args[0] === '--yes') args.shift();
const callerSpec = args.shift() || '';
if (!/^@deepseek-ai\/dsh@/.test(callerSpec)) fail('unexpected package spec: ' + callerSpec);
if (!process.env.DSH_HOME) fail('fake DSH requires an isolated DSH_HOME');

if (args[0] === '--version') {
  process.stdout.write('0.3.0-rc.4\n');
  process.exit(0);
}

if (args[0] === '--dump-config') {
  let profile = null;
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--profile') profile = args[i + 1];
  if (!profile) fail('missing --profile');
  const dir = profileDirFor(profile);
  initializeProfile(dir, profile);
  process.stdout.write('# fake dump-config; no application code loaded\n');
  process.exit(0);
}

if (args[0] !== 'plugin') fail('unsupported fake DSH command: ' + args.join(' '));
let profile = null;
const positional = [];
for (let i = 1; i < args.length; i += 1) {
  if (args[i] === '--profile') {
    profile = args[i + 1];
    i += 1;
  } else if (args[i].startsWith('--registry=')) {
    continue;
  } else {
    positional.push(args[i]);
  }
}
if (!profile) fail('missing --profile for plugin command');
const dir = profileDirFor(profile);
const manifestPath = path.join(dir, 'package.json');
if (!fs.existsSync(manifestPath)) fail('profile does not exist: ' + dir);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.dependencies = manifest.dependencies || {};
const bundles = manifest.dsh.profile.bundles;
const nodeModules = path.join(dir, 'node_modules');

function assertPreviouslySelectedBundlesResolve() {
  for (const bundle of bundles) {
    if (bundle.startsWith('@deepseek-ai/')) continue;
    const manifestFile = path.join(nodeModules, bundle, 'package.json');
    if (!fs.existsSync(manifestFile)) {
      fail(`Error: dsh: cannot resolve profile bundle "${bundle}" from the dsh installation or ${dir}`, 1);
    }
  }
}

function ensureFakePackage(name, version, asDirectory) {
  const dir = path.join(nodeModules, name);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, 'package.json'))) writeJson(path.join(dir, 'package.json'), { name, version });
  if (asDirectory === false) return dir;
  return dir;
}

function addOne(rawSpec) {
  const isLocal = /^(?:[A-Za-z]:[\\/]|[\\/]|\.\.?[\\/])/.test(rawSpec);
  if (isLocal) {
    const target = path.resolve(rawSpec);
    const sourceManifestPath = path.join(target, 'package.json');
    if (!fs.existsSync(sourceManifestPath)) fail('local package missing: ' + target);
    const source = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'));
    const linkPath = path.join(nodeModules, source.name);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    let existing = null;
    try { existing = fs.lstatSync(linkPath); } catch { /* missing is expected */ }
    if (existing && existing.isSymbolicLink()) fs.unlinkSync(linkPath);
    if (!fs.existsSync(linkPath)) fs.symlinkSync(target, linkPath, 'junction');
    // pnpm records the link specifier with forward slashes, even on Windows.
    manifest.dependencies[source.name] = 'link:' + rawSpec.replace(/\\/g, '/');
    if (source.dsh && source.dsh.bundle && !bundles.includes(source.name)) bundles.push(source.name);
    return;
  }
  const scoped = rawSpec.startsWith('@');
  const at = rawSpec.lastIndexOf('@');
  const name = scoped ? rawSpec.slice(0, at) : rawSpec.split('@')[0];
  const version = at > 0 ? rawSpec.slice(at + 1) : '0.0.0';
  if (name === '@tencent-connect/dsh-qqbot' || name === '@tencent-connect/qqbot-nodejs') {
    ensureFakePackage(name, version);
    manifest.dependencies[name] = version;
    if (name === '@tencent-connect/dsh-qqbot' && !bundles.includes(name)) bundles.push(name);
    return;
  }
  fail('fake registry package not supported: ' + rawSpec);
}

if (positional[0] === 'add') {
  assertPreviouslySelectedBundlesResolve();
  for (const rawSpec of positional.slice(1)) addOne(rawSpec);
  writeJson(manifestPath, manifest);
  assertPreviouslySelectedBundlesResolve();
  process.exit(0);
}
fail('unsupported fake plugin subcommand: ' + positional.join(' '));
