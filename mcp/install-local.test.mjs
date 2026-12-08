import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../scripts/install-local.mjs', import.meta.url));
const source = fileURLToPath(new URL('..', import.meta.url));
test('local installer dry-run, lockfile install, content manifest, executable modes and transactional backup', { timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'gdeck-install-'));
  const target = join(root, 'installation');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [installer, '--target', target, ...args], { encoding: 'utf8', timeout: 55000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  try {
    const dry = JSON.parse(run('--dry-run'));
    assert.equal(dry.target, target);
    assert.equal(existsSync(target), false);
    run();
    const first = JSON.parse(readFileSync(join(target, 'installation.json'), 'utf8'));
    assert.equal(first.toolVersion, JSON.parse(readFileSync(join(source, 'package.json'))).version);
    assert.match(first.sourceCommit, /^[a-f0-9]{40}$/);
    assert.ok(first.sourceRepository.includes('GodotFlightDeck'));
    assert.equal(typeof first.sourceDirty, 'boolean');
    assert.equal(first.dependenciesInstalledFromLockfile, true);
    assert.equal(first.backup, null);
    assert.match(first.service.buildId, /^[a-f0-9]{64}$/);
    assert.equal(first.service.version, first.toolVersion);
    assert.equal(first.service.schemaVersion, 2);
    assert.ok(existsSync(join(target, 'mcp/node_modules/@modelcontextprotocol/sdk/package.json')));
    assert.ok(Object.keys(first.sourceFiles).length > 100);
    for (const [path, hash] of Object.entries(first.sourceFiles)) {
      assert.ok(!path.includes('node_modules'));
      assert.equal(hash, createHash('sha256').update(readFileSync(join(source, path))).digest('hex'), path);
      assert.equal(hash, createHash('sha256').update(readFileSync(join(target, path))).digest('hex'), path);
    }
    for (const path of first.executableFiles) assert.equal(statSync(join(target, path)).mode & 0o111, 0o111);
    writeFileSync(join(target, 'previous-install-marker'), 'retained');
    run('--dry-run');
    assert.deepEqual(readdirSync(root), ['installation']);
    run();
    const second = JSON.parse(readFileSync(join(target, 'installation.json'), 'utf8'));
    assert.ok(second.backup.startsWith(`${target}.backup-`));
    assert.equal(readFileSync(join(second.backup, 'previous-install-marker'), 'utf8'), 'retained');
    assert.equal(existsSync(join(target, 'previous-install-marker')), false);
    assert.deepEqual(second.sourceFiles, first.sourceFiles);
    assert.equal(second.service.buildId, first.service.buildId);
    assert.equal(readdirSync(root).filter(name => name.includes('.staging-')).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
