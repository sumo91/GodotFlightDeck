#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
let target = join(homedir(), '.local/share/godot-flight-deck');
let dryRun = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--dry-run') dryRun = true;
  else if (args[i] === '--target' && args[i + 1] && !args[i + 1].startsWith('--')) target = resolve(args[++i]);
  else throw new Error('Usage: node scripts/install-local.mjs [--dry-run] [--target <dir>]');
}
if (source === target || source.startsWith(`${target}/`)) throw new Error('Install target must not contain the source checkout');
if (existsSync(target) && (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink())) {
  throw new Error('Install target must be a directory, not a symlink');
}
const pkg = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const executableFiles = ['cli/gdeck.mjs', 'bin/gdeck.mjs', 'mcp/server.mjs'];
function command(executable, argv, cwd = source) {
  const result = spawnSync(executable, argv, { cwd, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${executable} ${argv[0]} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
  return result.stdout.trim();
}
const sourceCommit = command('git', ['rev-parse', 'HEAD']);
const sourceRepository = command('git', ['remote', 'get-url', 'origin']).replace(/\.git$/, '');
const sourceDirty = Boolean(command('git', ['status', '--porcelain', '--untracked-files=normal']));
const sourceFiles = {};
function collect(path) {
  if (['node_modules', '.DS_Store'].includes(path.split('/').at(-1))) return;
  const metadata = lstatSync(join(source, path));
  if (metadata.isSymbolicLink()) throw new Error(`Package source must not contain symbolic links: ${path}`);
  if (metadata.isDirectory()) {
    for (const name of readdirSync(join(source, path)).sort()) collect(`${path}/${name}`);
  } else if (metadata.isFile()) {
    sourceFiles[path] = createHash('sha256').update(readFileSync(join(source, path))).digest('hex');
  } else throw new Error(`Unsupported package file: ${path}`);
}
for (const entry of ['package.json', ...pkg.files]) collect(entry.replace(/\/$/, ''));
if (dryRun) {
  console.log(JSON.stringify({ dryRun, target, toolVersion: pkg.version, sourceCommit, sourceDirty, sourceRepository, sourceFiles, executableFiles }, null, 2));
} else {
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(`${target}.staging-`);
  const backup = existsSync(target) ? `${target}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}` : null;
  let movedPrevious = false;
  try {
    for (const [path, expected] of Object.entries(sourceFiles)) {
      const destination = join(staging, path);
      mkdirSync(dirname(destination), { recursive: true });
      cpSync(join(source, path), destination);
      if (createHash('sha256').update(readFileSync(destination)).digest('hex') !== expected) throw new Error(`Source changed during install: ${path}`);
    }
    command(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], join(staging, 'mcp'));
    for (const path of executableFiles) chmodSync(join(staging, path), 0o755);
    const service = JSON.parse(command(process.execPath, ['--input-type=module', '-e', `const { SERVICE_INFO } = await import(${JSON.stringify(pathToFileURL(join(staging, 'mcp/server.mjs')).href)}); console.log(JSON.stringify(SERVICE_INFO));`]));
    writeFileSync(join(staging, 'installation.json'), `${JSON.stringify({
      toolVersion: pkg.version, sourceCommit, sourceRepository, sourceDirty, sourceFiles,
      dependenciesInstalledFromLockfile: true, backup, service, executableFiles,
    }, null, 2)}\n`);
    if (backup) { renameSync(target, backup); movedPrevious = true; }
    try { renameSync(staging, target); }
    catch (error) {
      if (movedPrevious) renameSync(backup, target);
      throw error;
    }
    console.log(JSON.stringify({ target, backup, sourceCommit, sourceDirty, buildId: service.buildId, files: Object.keys(sourceFiles).length }, null, 2));
    console.log('Existing gdeck symlinks are preserved; ~/.local/bin/gdeck and /opt/homebrew/bin/gdeck can continue pointing to ~/.local/share/godot-flight-deck/cli/gdeck.mjs.');
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
