import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVerificationPlan } from '../cli/verification-plan.mjs';
import { appendVerificationJournalRecord, closeVerificationJournal, createVerificationJournal, projectVerificationJournalSeal } from '../cli/evidence-journal.mjs';
import { applyEvidenceRetention, resolveEvidenceRetention, RETENTION_MAX_BYTES, RETENTION_INVOCATION_RESERVE_BYTES, RETENTION_MAX_NAMESPACES } from '../cli/evidence-retention.mjs';
import { findAvailableEditorPort } from '../cli/project-config.mjs';
import { diagnosticHints, renderCliFailureSummary } from '../cli/diagnostics.mjs';

const cli = fileURLToPath(new URL('../cli/gdeck.mjs', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const frozenHint = 'Hint: gdeck verify executes inside a frozen snapshot without res://.gdeck/; write fixture captures to user:// or probe.capture_checkpoint().';

function temporaryRoot(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-wave3-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function projectAt(root, name = 'project') {
  const project = join(root, name);
  mkdirSync(join(project, '.gdeck/reports'), { recursive: true });
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, '.gdeck/config.json'), JSON.stringify({ verify: { doctor: false, check: false, unit: false } }));
  return project;
}

function fixturePlan(project, index, outputPath = join(project, '.gdeck/reports', `verify-${new Date(Date.now() - 86400000 + index * 1000).toISOString()}.json`)) {
  return resolveVerificationPlan({ project, outputPath, invocationIdentity: hash(String(index)),
    // Fixture construction must not reclaim any previously constructed evidence.
    retentionCandidateManifest: [] });
}

function namespaceFixture(project, index, { state = 'sealed', payload = null } = {}) {
  const plan = fixturePlan(project, index);
  const binding = plan.evidenceBinding;
  const writer = createVerificationJournal(plan);
  try {
    if (state !== 'incomplete') {
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, resultEnvelope: { schemaVersion: 1, verdict: 'PASSED' },
        verificationPlanDigest: plan.digest, evidenceBinding: binding,
        journal: { path: binding.journalPath, invocationIdentity: plan.invocationIdentity } }));
      writeFileSync(binding.outputPath, bytes);
      appendVerificationJournalRecord(writer, 'report_binding', { outputPath: binding.outputPath, sha256: hash(bytes), size: bytes.length }, 1);
    }
  } finally { closeVerificationJournal(writer); }
  if (state !== 'live') rmSync(binding.ownerPath);
  if (state === 'unverifiable') writeFileSync(binding.outputPath, 'tampered report');
  if (payload) writeFileSync(join(binding.namespacePath, 'payload'), payload);
  const time = new Date(Date.now() - 86400000 + index * 1000);
  utimesSync(binding.namespacePath, time, time);
  assert.equal(projectVerificationJournalSeal(binding.journalPath).seal,
    state === 'live' ? 'sealed' : state);
  return plan;
}

function retentionIdentity(plan) {
  return { project: plan.project, evidenceRoot: dirname(plan.evidenceBinding.lockPath),
    currentNamespace: plan.evidenceBinding.namespacePath, outputPath: plan.evidenceBinding.outputPath,
    invocationIdentity: plan.invocationIdentity };
}

function applyCandidates(plan, candidates) {
  applyEvidenceRetention({ ...plan, evidenceBinding: { ...plan.evidenceBinding, retentionCandidates: candidates } });
}

test('64 timestamped sealed namespaces roll oldest first, validate frozen identities, and prune empty output tokens', t => {
  const project = projectAt(temporaryRoot(t));
  const previous = Array.from({ length: RETENTION_MAX_NAMESPACES }, (_, i) => namespaceFixture(project, i));
  const tiedTime = new Date(Date.now() - 2 * 86400000);
  for (const plan of previous.slice(0, 2)) utimesSync(plan.evidenceBinding.namespacePath, tiedTime, tiedTime);
  const expected = previous.slice(0, 2).map(plan => plan.evidenceBinding.namespacePath).sort()[0];
  const next = fixturePlan(project, 1000);
  const identity = retentionIdentity(next);
  const candidates = resolveEvidenceRetention(identity);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].reason, 'rolling_sealed_quota');
  assert.equal(candidates[0].path, expected);
  assert.deepEqual(resolveEvidenceRetention(identity, { retentionCandidateManifest: candidates }), candidates);
  const record = candidates[0].entries.find(entry => entry.type === 'file');
  const recordPath = join(expected, record.path);
  const original = readFileSync(recordPath);
  writeFileSync(recordPath, Buffer.alloc(original.length, 32));
  assert.throws(() => resolveEvidenceRetention(identity, { retentionCandidateManifest: candidates }), /identity changed/);
  assert.throws(() => applyCandidates(next, candidates), /identity changed/);
  writeFileSync(recordPath, original);
  applyCandidates(next, candidates);
  assert.equal(existsSync(expected), false);
  assert.equal(existsSync(dirname(expected)), false);
  assert.equal(readdirSync(identity.evidenceRoot).length, RETENTION_MAX_NAMESPACES - 1);
  assert.deepEqual(resolveEvidenceRetention(identity), []);
  assert.deepEqual(resolveEvidenceRetention(identity, {
    retentionCandidateManifest: candidates, retentionEffectsMayBeFulfilled: true,
  }), candidates);
  for (const plan of previous) assert.equal(existsSync(plan.evidenceBinding.namespacePath), plan.evidenceBinding.namespacePath !== expected);
});

test('byte quota rolls multiple oldest sealed namespaces using real hashed payload bytes', t => {
  const project = projectAt(temporaryRoot(t));
  const payload = Buffer.alloc(60 * 1024 * 1024, 97);
  assert.ok(payload.length * 6 > RETENTION_MAX_BYTES - RETENTION_INVOCATION_RESERVE_BYTES);
  const previous = Array.from({ length: 6 }, (_, i) => namespaceFixture(project, i, { payload }));
  const next = fixturePlan(project, 1000);
  const candidates = resolveEvidenceRetention(retentionIdentity(next));
  assert.deepEqual(candidates.map(candidate => candidate.path), previous.slice(0, 2).map(plan => plan.evidenceBinding.namespacePath));
  assert.ok(candidates.every(candidate => candidate.reason === 'rolling_sealed_quota'));
  assert.ok(candidates.every(candidate => candidate.entries.some(entry => entry.size === payload.length && entry.sha256 === hash(payload))));
  applyCandidates(next, candidates);
  for (const candidate of candidates) assert.equal(existsSync(dirname(candidate.path)), false);
  assert.deepEqual(resolveEvidenceRetention(retentionIdentity(next)), []);
});

for (const state of ['incomplete', 'unverifiable', 'live']) {
  test(`rolling quota still refuses 64 recent ${state} namespaces`, t => {
    const project = projectAt(temporaryRoot(t));
    const previous = Array.from({ length: RETENTION_MAX_NAMESPACES }, (_, i) => namespaceFixture(project, i, { state }));
    assert.throws(() => resolveEvidenceRetention(retentionIdentity(fixturePlan(project, 1000))),
      /Verification evidence retention quota cannot be safely reclaimed/);
    assert.ok(previous.every(plan => existsSync(plan.evidenceBinding.namespacePath)));
  });
}

test('immediate supersession stays eligible and cleanup preserves a nonempty current output token', t => {
  const project = projectAt(temporaryRoot(t));
  const previous = namespaceFixture(project, 0);
  const next = fixturePlan(project, 1, previous.evidenceBinding.outputPath);
  mkdirSync(next.evidenceBinding.namespacePath);
  writeFileSync(next.evidenceBinding.ownerPath, 'current invocation');
  const candidates = resolveEvidenceRetention(retentionIdentity(next));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].reason, 'superseded_sealed');
  applyCandidates(next, candidates);
  assert.equal(existsSync(previous.evidenceBinding.namespacePath), false);
  assert.equal(readFileSync(next.evidenceBinding.ownerPath, 'utf8'), 'current invocation');
});

function runCli(cwd, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', timeout: 20000, env: { ...process.env, GDECK_CURSOR_COMPAT: '1', NO_COLOR: '1' },
  });
  assert.equal(result.error, undefined);
  return result;
}

test('init allocates sibling ports and repeated init/sync-addon preserve the existing port', t => {
  const root = temporaryRoot(t);
  for (const [name, config] of [
    ['one', '{"editorBridge":{"port":47835}}'], ['two', '{"editorBridge":{"port":47836}}'],
    ['broken', '{malformed'], ['string', '{"editorBridge":{"port":"47837"}}'],
    ['invalid', '{"editorBridge":{"port":65536}}'],
  ]) {
    mkdirSync(join(root, name, '.gdeck'), { recursive: true });
    writeFileSync(join(root, name, '.gdeck/config.json'), config);
  }
  const project = projectAt(root);
  rmSync(join(project, '.gdeck/config.json'));
  assert.equal(findAvailableEditorPort(project), 47837);
  assert.equal(findAvailableEditorPort(project, 49000), 49000);
  for (const command of ['init', 'sync-addon', 'init']) {
    const result = runCli(root, command, project);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(readFileSync(join(project, '.gdeck/config.json'))).editorBridge.port, 47837);
  }
  assert.equal(findAvailableEditorPort(project), 47837, 'the project itself must not reserve its own port');
  const isolatedRoot = temporaryRoot(t);
  const isolated = projectAt(isolatedRoot);
  rmSync(join(isolated, '.gdeck/config.json'));
  const result = runCli(isolatedRoot, 'init', isolated);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(readFileSync(join(isolated, '.gdeck/config.json'))).editorBridge.port, 47835);
});

test('port allocation ignores symlink siblings', { skip: process.platform === 'win32' }, t => {
  const root = temporaryRoot(t);
  const external = projectAt(temporaryRoot(t));
  writeFileSync(join(external, '.gdeck/config.json'), '{"editorBridge":{"port":47835}}');
  symlinkSync(external, join(root, 'linked-project'));
  assert.equal(findAvailableEditorPort(projectAt(root)), 47835);
});

test('CLI hints explain swapped scenario arguments and native-smoke while retaining other errors', t => {
  const root = temporaryRoot(t);
  const project = projectAt(root);
  const swapped = runCli(root, 'scenario', project, 'smoke');
  assert.equal(swapped.status, 1);
  assert.ok(swapped.stderr.includes(`Not a Godot project: ${join(root, 'smoke')}. Usage: gdeck scenario <name|file> [project] (arguments look swapped: put the scenario name before the project path)`));
  const normal = runCli(root, 'scenario', 'smoke', join(root, 'missing'));
  assert.equal(normal.status, 1);
  assert.ok(normal.stderr.includes(`Not a Godot project: ${join(root, 'missing')}`));
  assert.doesNotMatch(normal.stderr, /arguments look swapped/);
  const native = runCli(root, 'native-smoke');
  assert.equal(native.status, 1);
  assert.ok(native.stderr.includes("Unknown command: native-smoke (native smoke runs via exports.nativeSmoke during 'gdeck export' or 'gdeck verify'; run 'gdeck help' to list commands)"));
  const unknown = runCli(root, 'not-a-command');
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stderr.trim(), 'Flight Deck: Unknown command: not-a-command');
});

test('frozen-snapshot hint stays bounded and text-only without changing verdict, classification, or unrelated summaries', () => {
  const streams = { stderr: "ERROR: Could not create directory: 'res://.gdeck/captures/private-name'\n  at: fixture\nERROR: res://.gdeck/second\n" };
  const report = { resultEnvelope: { verdict: 'INCONCLUSIVE', failureClassification: { code: 'unknown' } },
    cases: Array.from({ length: 5 }, (_, i) => ({ name: `case${i}`, passed: false, failures: ['one', 'two'] })) };
  const original = structuredClone(report);
  const hints = diagnosticHints(streams);
  const text = renderCliFailureSummary({ streams, report });
  assert.equal(text.split(frozenHint).length, 2);
  assert.ok(text.split('\n').length <= 15);
  assert.deepEqual(report, original);
  assert.deepEqual(diagnosticHints(streams), hints);
  assert.doesNotMatch(JSON.stringify(hints), /res:\/\/.gdeck|private-name|frozen snapshot|capture_checkpoint/);
  for (const maxLines of [1, 2, 3, 5]) {
    assert.ok(renderCliFailureSummary({ streams, report, maxLines }).split('\n').length <= maxLines);
  }
  assert.equal(renderCliFailureSummary({ streams: { stderr: 'ERROR: unrelated' } }), '  First error (stderr:1):\n    ERROR: unrelated');
  assert.doesNotMatch(renderCliFailureSummary({ streams: { stderr: 'ERROR: unrelated\nERROR: res://.gdeck/later' } }), /Hint:/);
  assert.equal(renderCliFailureSummary(), '');
});
