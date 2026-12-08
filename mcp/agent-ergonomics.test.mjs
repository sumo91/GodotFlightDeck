import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { diagnosticHints, extractFirstErrorSnippet, renderCliFailureSummary } from '../cli/diagnostics.mjs';
import { resolveUnitFileOption } from '../cli/unit-binding.mjs';
import { resolveVerificationPlan } from '../cli/verification-plan.mjs';
import { generateInvocationIdentity } from '../cli/evidence-contract.mjs';
import { parseCliArguments } from '../registry/commands.mjs';
import { buildCliArgs as mcpBuildCliArgs } from './server.mjs';

const cli = fileURLToPath(new URL('../cli/gdeck.mjs', import.meta.url));
const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZkAAAAASUVORK5CYII=';

test('verify preflight exempts .gdignore and inactive export symlinks while blocking source symlinks', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-symlink-exempt-')));
  const project = join(root, 'project');
  const externalBuild = join(root, 'external-build');
  const externalDocs = join(root, 'external-docs');
  const externalScripts = join(root, 'external-scripts');
  try {
    mkdirSync(join(project, '.gdeck'), { recursive: true });
    mkdirSync(join(project, 'docs'), { recursive: true });
    mkdirSync(join(project, 'tests'), { recursive: true });
    mkdirSync(join(project, 'vendor', 'cache'), { recursive: true });
    mkdirSync(externalBuild, { recursive: true });
    mkdirSync(externalDocs, { recursive: true });
    mkdirSync(externalScripts, { recursive: true });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'tests', 'ok_test.gd'), 'extends RefCounted\n');
    writeFileSync(join(externalBuild, '.gdignore'), '');
    writeFileSync(join(externalBuild, 'artifact.bin'), 'binary-output');
    writeFileSync(join(externalDocs, '.gdignore'), '');
    writeFileSync(join(externalDocs, 'trace.log'), 'heavy-testing-artifact');
    writeFileSync(join(project, 'vendor', 'cache', '.gdignore'), '');
    symlinkSync(externalDocs, join(project, 'vendor', 'cache', 'nested-link'));
    symlinkSync(externalBuild, join(project, 'build'));
    symlinkSync(externalDocs, join(project, 'docs', 'testing'));

    const engine = join(root, 'engine.mjs');
    writeFileSync(engine, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const args = process.argv;
const value = prefix => args.find(x => x.startsWith(prefix))?.slice(prefix.length);
if (args.includes('--import')) process.exit(0);
const reportPath = value('--report=');
if (reportPath) {
  const binding = JSON.parse(Buffer.from(value('--gdeck-unit-binding='), 'base64url'));
  writeFileSync(reportPath, JSON.stringify({
    schema_version: 2, complete: true, unit_binding: binding, status: 'passed',
    summary: { total: 1, passed: 1, failed: 0, assertions: 1, duration_ms: 1 },
    cases: [{ name: 'test_ok', file: 'res://tests/ok_test.gd', passed: true, assertions: 1, failures: [], failure_details: [], failure_kind: 'none', duration_ms: 1 }],
  }));
}
`, { mode: 0o700 });

    writeFileSync(join(project, '.gdeck', 'config.json'), JSON.stringify({
      godotPath: engine,
      verificationProfiles: { fast: { doctor: false, check: false, unit: true } },
      exports: { targets: { windows: { preset: 'Windows Desktop', path: 'build/windows/game.exe' } } },
    }));

    const output = join(project, '.gdeck', 'reports', 'verify-exempt.json');
    const result = spawnSync(process.execPath, [cli, 'verify', project, '--profile', 'fast', '--output', output, '--timeout', '5'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(report.resultEnvelope.verdict, 'PASSED');

    // Removing .gdignore from externalBuild still allows build symlink via inactive exports.targets config.
    rmSync(join(externalBuild, '.gdignore'));
    const planWithExportDir = resolveVerificationPlan({
      project,
      outputPath: join(project, '.gdeck', 'reports', 'verify-export-dir.json'),
      verificationProfile: 'fast',
      invocationIdentity: generateInvocationIdentity(),
    });
    assert.ok(planWithExportDir.sourceExclusions.some((item) => item.path === 'build' && item.subtree === true));

    // A non-.gdignore source symlink must still be rejected.
    writeFileSync(join(externalScripts, 'evil.gd'), 'extends Node\n');
    symlinkSync(externalScripts, join(project, 'scripts'));
    assert.throws(() => resolveVerificationPlan({
      project,
      outputPath: join(project, '.gdeck', 'reports', 'verify-bad-link.json'),
      verificationProfile: 'fast',
      invocationIdentity: generateInvocationIdentity(),
    }), /Verification source tree must not contain symbolic links/);
    rmSync(join(project, 'scripts'));

    // A dangling symlink must still be rejected.
    symlinkSync(join(root, 'does-not-exist'), join(project, 'dangling'));
    assert.throws(() => resolveVerificationPlan({
      project,
      outputPath: join(project, '.gdeck', 'reports', 'verify-dangling.json'),
      verificationProfile: 'fast',
      invocationIdentity: generateInvocationIdentity(),
    }), /Verification source tree must not contain symbolic links/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bounded CLI failure summary inlines first script error and top 3 failed assertions without altering diagnosticHints privacy', () => {
  const stderr = [
    'Godot Engine v4.7.2',
    'SCRIPT ERROR: Parse Error: Cannot infer the type of "cleared" variable because the value does not have a set type.',
    '          at: GDScript::reload (res://game/world/world_view.gd:493)',
    '          GDScript backtrace (most recent call first):',
    '              [0] _init (res://tests/world_test.gd:10)',
  ].join('\n');

  const hints = diagnosticHints({ stderr });
  assert.equal(hints.rawTextWithheld, true);
  assert.doesNotMatch(JSON.stringify(hints), /cleared/);

  const snippet = extractFirstErrorSnippet({ stderr });
  assert.equal(snippet.stream, 'stderr');
  assert.equal(snippet.line, 2);
  assert.match(snippet.lines[0], /Cannot infer the type of "cleared"/);
  assert.match(snippet.lines[1], /world_view\.gd:493/);

  const report = {
    cases: [
      { name: 'test_one', file: 'res://tests/a_test.gd', passed: false, failure_kind: 'assertion', failures: ['Expected 10, received 4'], failure_details: [] },
      { name: 'test_two', file: 'res://tests/a_test.gd', passed: false, failure_kind: 'compile_error', failures: ['Parse Error: bad type'], failure_details: [] },
      { name: 'test_three', file: 'res://tests/b_test.gd', passed: false, failure_kind: 'assertion', failures: ['Expected true, received false'], failure_details: [] },
      { name: 'test_four', file: 'res://tests/b_test.gd', passed: false, failure_kind: 'assertion', failures: ['Should not be printed'], failure_details: [] },
    ],
  };
  const rendered = renderCliFailureSummary({ streams: { stderr }, report, maxLines: 15, maxCases: 3 });
  const lines = rendered.split('\n');
  assert.ok(lines.length <= 15, `expected <= 15 lines, got ${lines.length}`);
  assert.match(rendered, /Cannot infer the type of "cleared"/);
  assert.match(rendered, /test_one/);
  assert.match(rendered, /Expected 10, received 4/);
  assert.match(rendered, /test_two/);
  assert.match(rendered, /test_three/);
  assert.doesNotMatch(rendered, /test_four/);
  assert.match(rendered, /\.\.\. and 1 more failed case\(s\)/);
});

test('capture publishes named checkpoint screenshots atomically and rolls back on invalid checkpoints', { skip: process.platform === 'win32' }, () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-checkpoints-cli-')));
  try {
    const engine = join(project, 'engine.mjs');
    writeFileSync(engine, `#!${process.execPath}
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const arg = name => process.argv.find(v => v.startsWith(name + '='))?.slice(name.length + 1);
const image = arg('--gdeck-capture');
const checkpointsDir = arg('--gdeck-checkpoints-dir');
const report = arg('--gdeck-report');
const mode = process.env.GDECK_CP_MODE;
mkdirSync(checkpointsDir, { recursive: true });
const png = Buffer.from('${pngBase64}', 'base64');
writeFileSync(image, png);
const cp1 = join(checkpointsDir, '01-close_view.png');
const cp2 = join(checkpointsDir, '02-strategic_view.png');
writeFileSync(cp1, png);
writeFileSync(cp2, mode === 'bad-checkpoint' ? Buffer.from('not-a-png') : png);
writeFileSync(report, JSON.stringify({
  capture: image,
  capture_error: 0,
  captures: [
    { label: 'close_view', frame: 10, path: cp1 },
    { label: 'strategic_view', frame: 20, path: cp2 },
  ],
}));
`, { mode: 0o700 });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.gdeck'));
    writeFileSync(join(project, '.gdeck', 'config.json'), JSON.stringify({ godotPath: engine, profiles: { default: { frames: 20, userArgs: [] } } }));

    const output = join(project, '.gdeck', 'captures', 'map.png');
    const bad = spawnSync(process.execPath, [cli, 'capture', project, '--output', output, '--timeout', '5'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1', GDECK_CP_MODE: 'bad-checkpoint' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(bad.status, 0);
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(join(project, '.gdeck', 'captures', 'map--close_view.png')), false);
    assert.equal(readdirSync(join(project, '.gdeck', 'reports')).length, 0);

    const good = spawnSync(process.execPath, [cli, 'capture', project, '--output', output, '--timeout', '5'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1', GDECK_CP_MODE: 'ok' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /Checkpoints: 2/);
    assert.match(good.stdout, /close_view \(frame 10\)/);
    assert.match(good.stdout, /strategic_view \(frame 20\)/);
    const closePath = join(project, '.gdeck', 'captures', 'map--close_view.png');
    const strategicPath = join(project, '.gdeck', 'captures', 'map--strategic_view.png');
    assert.equal(existsSync(closePath), true);
    assert.equal(existsSync(strategicPath), true);
    const reportFiles = readdirSync(join(project, '.gdeck', 'reports'));
    assert.equal(reportFiles.length, 1);
    const parsed = JSON.parse(readFileSync(join(project, '.gdeck', 'reports', reportFiles[0]), 'utf8'));
    assert.deepEqual(parsed.captures, [
      { label: 'close_view', frame: 10, path: closePath },
      { label: 'strategic_view', frame: 20, path: strategicPath },
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('unit --file resolves res:// and relative paths safely and --isolate-leaks bisects leaking test files', { skip: process.platform === 'win32' }, () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-unit-bisect-')));
  try {
    mkdirSync(join(project, '.gdeck'));
    mkdirSync(join(project, 'tests'));
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    for (const name of ['a_test.gd', 'b_test.gd', 'leaker_test.gd', 'z_test.gd']) {
      writeFileSync(join(project, 'tests', name), 'extends FlightDeckTest\n');
    }
    assert.equal(resolveUnitFileOption(project, 'tests/a_test.gd'), 'res://tests/a_test.gd');
    assert.equal(resolveUnitFileOption(project, 'res://tests/a_test.gd'), 'res://tests/a_test.gd');
    assert.throws(() => resolveUnitFileOption(project, '../outside.gd'), /must be inside the project/);
    assert.throws(() => resolveUnitFileOption(project, 'tests/missing_test.gd'), /does not exist/);

    // Verify CLI + MCP parsing of --file and --isolate-leaks.
    const parsedCli = parseCliArguments(['unit', project, '--file', 'res://tests/a_test.gd', '--isolate-leaks']);
    assert.equal(parsedCli.options.file, 'res://tests/a_test.gd');
    assert.equal(parsedCli.options['isolate-leaks'], true);
    const mcpArgs = mcpBuildCliArgs('validate', 'unit', { file: 'res://tests/a_test.gd', isolateLeaks: true }, project);
    const parsedMcp = parseCliArguments(mcpArgs);
    assert.equal(parsedMcp.options.file, 'res://tests/a_test.gd');
    assert.equal(parsedMcp.options['isolate-leaks'], true);

    // Stub engine: leaks whenever res://tests/leaker_test.gd is included.
    const engine = join(project, 'engine.mjs');
    writeFileSync(engine, `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv;
const val = prefix => args.find(x => x.startsWith(prefix))?.slice(prefix.length);
const reportPath = val('--report=');
const binding = JSON.parse(Buffer.from(val('--gdeck-unit-binding='), 'base64url'));
const singleFile = val('--file=');
const manifest = val('--files-manifest=');
const files = manifest
  ? readFileSync(manifest, 'utf8').split(/\\r?\\n/).filter(Boolean)
  : singleFile ? [singleFile] : ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://tests/leaker_test.gd', 'res://tests/z_test.gd'];
writeFileSync(reportPath, JSON.stringify({
  schema_version: 2, complete: true, unit_binding: binding, status: 'passed',
  summary: { total: files.length, passed: files.length, failed: 0, assertions: files.length, duration_ms: 1 },
  cases: files.map(f => ({ name: 'test_case', file: f, passed: true, assertions: 1, failures: [], failure_details: [], failure_kind: 'none', duration_ms: 1 })),
}));
if (files.includes('res://tests/leaker_test.gd')) {
  console.error('ERROR: 1 ObjectDB instances leaked at exit.');
  console.error('Leaked instance: UndoRedo:99999');
}
`, { mode: 0o700 });
    writeFileSync(join(project, '.gdeck', 'config.json'), JSON.stringify({ godotPath: engine }));

    // Single file mode on non-leaking file passes!
    const singlePass = spawnSync(process.execPath, [cli, 'unit', project, '--file', 'res://tests/a_test.gd', '--timeout', '5'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(singlePass.status, 0, singlePass.stdout + singlePass.stderr);
    assert.match(singlePass.stdout, /Cases:\s+1\/1/);

    // Full run without --isolate-leaks fails with leak snippet + actionable hint.
    const hintRun = spawnSync(process.execPath, [cli, 'unit', project, '--timeout', '5'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(hintRun.status, 0);
    assert.match(hintRun.stdout, /ObjectDB instances leaked/);
    assert.match(hintRun.stdout, /--isolate-leaks/);

    // Full run with --isolate-leaks bisects and attributes res://tests/leaker_test.gd!
    const bisectRun = spawnSync(process.execPath, [cli, 'unit', project, '--isolate-leaks', '--timeout', '10'], {
      env: { ...process.env, GODOT_BIN: engine, GDECK_CURSOR_COMPAT: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.notEqual(bisectRun.status, 0);
    assert.match(bisectRun.stdout, /Leak attribution \(--isolate-leaks\):/, bisectRun.stdout + '\nSTDERR:\n' + bisectRun.stderr);
    assert.match(bisectRun.stdout, /Suspect file\(s\): res:\/\/tests\/leaker_test\.gd/, bisectRun.stdout + '\nSTDERR:\n' + bisectRun.stderr);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('import preflight preserves importer addons, removes UI plugins, and restores exact settings on success and failure', { skip: process.platform === 'win32' }, async () => {
  const { prepareProjectImportsForSealing } = await import('../cli/verification-snapshot.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-import-plugins-')));
  try {
    const plugins = {
      flight_deck: 'extends EditorPlugin\nfunc _enter_tree():\n\tadd_import_plugin(null)\n',
      ui: '@tool\nextends EditorPlugin\nfunc _ready():\n\tload("res://texture.png")\n',
      importer: '@tool\nextends EditorPlugin\nfunc _enter_tree():\n\tadd_import_plugin(preload("helper.gd").new())\n',
      scene: '@tool\nextends EditorPlugin\n',
      post: 'extends EditorScenePostImportPlugin\n',
      converter: 'extends EditorResourceConversionPlugin\n',
    };
    for (const [name, script] of Object.entries(plugins)) {
      mkdirSync(join(root, 'addons', name), { recursive: true });
      writeFileSync(join(root, 'addons', name, 'plugin.cfg'), '[plugin]\nscript="plugin.gd"\n');
      writeFileSync(join(root, 'addons', name, 'plugin.gd'), script);
    }
    writeFileSync(join(root, 'addons/importer/helper.gd'), 'extends EditorImportPlugin\n');
    writeFileSync(join(root, 'addons/scene/helper.gd'), 'extends EditorSceneFormatImporter\n');
    const original = `config_version=5\r\n[unrelated]\r\nenabled=PackedStringArray("leave me")\r\n[editor_plugins]\r\nenabled=PackedStringArray(${Object.keys(plugins).map(n => `"res://addons/${n}/plugin.cfg"`).join(', ')})\r\n[rendering]\r\nrenderer/rendering_method="gl_compatibility"\r\n`;
    writeFileSync(join(root, 'project.godot'), original);
    const engine = join(root, 'engine.mjs');
    writeFileSync(engine, `#!${process.execPath}
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
writeFileSync('observed.txt', readFileSync('project.godot'));
if (existsSync('fail')) { console.error('ERROR: terminal importer failure'); process.exit(1); }
`, { mode: 0o700 });
    for (const failure of [false, true]) {
      if (failure) writeFileSync(join(root, 'fail'), '');
      const run = prepareProjectImportsForSealing(root, { godot: engine, timeoutMs: 3000 });
      if (failure) await assert.rejects(run, /import preparation failed/);
      else await run;
      const observed = readFileSync(join(root, 'observed.txt'), 'utf8');
      assert.doesNotMatch(observed, /addons\/(flight_deck|ui)\//);
      for (const name of ['importer', 'scene', 'post', 'converter']) assert.ok(observed.includes(`addons/${name}/plugin.cfg`));
      assert.match(observed, /enabled=PackedStringArray\("leave me"\)/);
      assert.equal(readFileSync(join(root, 'project.godot'), 'utf8'), original);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const mode of ['created', 'updated', 'settled', 'unchanged', 'failed', 'error-output', 'timeout', 'still-pending']) {
  test(`import preflight bounded secondary pass: ${mode}`, { skip: process.platform === 'win32' }, async () => {
    const { prepareProjectImportsForSealing } = await import('../cli/verification-snapshot.mjs');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-import-pass-')));
    try {
      writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
      if (mode === 'updated' || mode === 'unchanged') writeFileSync(join(root, 'texture.png'), 'original');
      const engine = join(root, 'engine.mjs');
      writeFileSync(engine, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
const mode = ${JSON.stringify(mode)};
const pass = existsSync('passes') ? Number(readFileSync('passes', 'utf8')) + 1 : 1;
writeFileSync('passes', String(pass));
if (mode !== 'unchanged') {
  writeFileSync('texture.png', 'extracted');
  utimesSync('texture.png', 100, 100);
}
if (mode === 'failed') process.exit(1);
if (mode === 'error-output') console.error('ERROR: importer failure with zero exit');
if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 5000));
if (mode === 'updated' && pass === 1) {
  writeFileSync('texture.png.import', 'old'); utimesSync('texture.png.import', 50, 50);
} else if (mode === 'settled' || (pass === 2 && mode !== 'still-pending')) {
  writeFileSync('texture.png.import', 'imported'); utimesSync('texture.png.import', 200, 200);
}
`, { mode: 0o700 });
      const run = prepareProjectImportsForSealing(root, { godot: engine, timeoutMs: mode === 'timeout' ? 500 : 3000 });
      if (['failed', 'error-output', 'timeout', 'still-pending'].includes(mode)) await assert.rejects(run);
      else {
        const timings = await run;
        assert.equal(timings.passes.length, ['created', 'updated'].includes(mode) ? 2 : 1);
      }
      assert.equal(Number(readFileSync(join(root, 'passes'), 'utf8')), ['created', 'updated', 'still-pending'].includes(mode) ? 2 : 1);
      assert.equal(readFileSync(join(root, 'project.godot'), 'utf8'), 'config_version=5\n');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('import preparation keeps source-byte drift detection strict for changed and newly generated PNGs', { skip: process.platform === 'win32' }, async () => {
  const { createVerificationSnapshot } = await import('../cli/verification-snapshot.mjs');
  for (const existing of [true, false]) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-import-drift-')));
    try {
      mkdirSync(join(root, '.gdeck'));
      writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
      writeFileSync(join(root, 'model.glb'), 'fake model');
      if (existing) writeFileSync(join(root, 'texture.png'), 'planned texture');
      const engine = join(root, 'engine.mjs');
      writeFileSync(engine, `#!${process.execPath}
import { writeFileSync, utimesSync } from 'node:fs';
writeFileSync('texture.png', 'different texture'); utimesSync('texture.png', 100, 100);
writeFileSync('texture.png.import', 'settled'); utimesSync('texture.png.import', 200, 200);
`, { mode: 0o700 });
      writeFileSync(join(root, '.gdeck/config.json'), JSON.stringify({ godotPath: engine, verificationProfiles: { fast: { check: true, unit: false } } }));
      const plan = resolveVerificationPlan({ project: root, verificationProfile: 'fast', timeoutSeconds: 5, invocationIdentity: generateInvocationIdentity() });
      await assert.rejects(createVerificationSnapshot(plan), error => error.resultClassification === 'plan_drift');
      if (existing) assert.equal(readFileSync(join(root, 'texture.png'), 'utf8'), 'planned texture');
      else assert.equal(existsSync(join(root, 'texture.png')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
