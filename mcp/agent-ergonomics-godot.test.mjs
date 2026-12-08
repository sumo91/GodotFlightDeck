import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const godot = process.env.GODOT_BIN;
const cli = fileURLToPath(new URL('../cli/gdeck.mjs', import.meta.url));
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');

function runCli(args, envExtra = {}, timeout = 30000) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: {
      ...process.env,
      GODOT_BIN: godot,
      GDECK_CODEX_DIRECT: '1',
      GDECK_CURSOR_COMPAT: '1',
      ...envExtra,
    },
    encoding: 'utf8',
    timeout,
  });
}

test('real Godot 4.7.2: unit compile/runtime errors fail truthfully (no false-green count), inline error text, --file fast mode, and --isolate-leaks', { skip: !godot || process.platform === 'win32', timeout: 90000 }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-ergonomics-godot-')));
  const project = join(root, 'project');
  const externalBuild = join(root, 'external-build');
  const isolatedHome = join(root, 'home');
  const env = {
    HOME: isolatedHome,
    XDG_DATA_HOME: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome,
    XDG_CACHE_HOME: isolatedHome,
  };
  try {
    mkdirSync(project, { recursive: true });
    mkdirSync(externalBuild, { recursive: true });
    mkdirSync(isolatedHome, { recursive: true });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n[application]\nconfig/name="GDeck Ergonomics"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n[node name="Root" type="Node2D"]\n');
    const init = runCli(['init', project], env);
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const check = runCli(['check', project, '--timeout', '30'], env);
    assert.equal(check.status, 0, check.stdout + check.stderr);

    const configPath = join(project, '.gdeck', 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.godotPath = godot;
    config.verificationProfiles = { fast: { doctor: false, check: true, unit: true } };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    // Item 1: symlinked build dir with .gdignore should pass real Godot verify --profile fast!
    writeFileSync(join(externalBuild, '.gdignore'), '');
    writeFileSync(join(externalBuild, 'large.bin'), 'placeholder');
    symlinkSync(externalBuild, join(project, 'build'));

    mkdirSync(join(project, 'tests'), { recursive: true });
    writeFileSync(join(project, 'tests', 'alpha_test.gd'), [
      'extends FlightDeckTest',
      'func test_alpha_one() -> void:',
      '\tOS.delay_msec(300)',
      '\tassert_equal(2 + 2, 4)',
      'func test_alpha_two() -> void:',
      '\tassert_true(true)',
    ].join('\n') + '\n');
    writeFileSync(join(project, 'tests', 'beta_test.gd'), [
      'extends FlightDeckTest',
      'func test_beta_one() -> void:',
      '\tassert_equal("ok", "ok")',
    ].join('\n') + '\n');

    const verifyOk = runCli(['verify', project, '--profile', 'fast', '--timeout', '30'], env, 45000);
    assert.equal(verifyOk.status, 0, verifyOk.stdout + verifyOk.stderr);
    assert.match(verifyOk.stdout, /Verdict: PASSED/);

    // Item 5 (prescan): total case count is known (3, not ?) before the first case finishes.
    const progressRun = runCli(['unit', project, '--verbosity', 'diagnostic', '--timeout', '30'], env);
    assert.equal(progressRun.status, 0, progressRun.stdout + progressRun.stderr);
    assert.match(progressRun.stderr, /\/3\b/, progressRun.stderr);
    assert.doesNotMatch(progressRun.stderr, /\/\?/, progressRun.stderr);

    // Item 5a: --file single-file fast mode runs ONLY alpha_test.gd (2 cases, not 3).
    const singleReport = join(project, '.gdeck', 'reports', 'single.json');
    const singleRun = runCli(['unit', project, '--file', 'res://tests/alpha_test.gd', '--output', singleReport, '--timeout', '30'], env);
    assert.equal(singleRun.status, 0, singleRun.stdout + singleRun.stderr);
    assert.match(singleRun.stdout, /Cases:\s+2\/2/);
    const singleData = JSON.parse(readFileSync(singleReport, 'utf8'));
    assert.equal(singleData.summary.total, 2);
    assert.equal(singleData.file, 'res://tests/alpha_test.gd');

    // Item 2 + Item 3: broken dependent script loaded dynamically inside a test case MUST NOT yield 3/3 false-green!
    writeFileSync(join(project, 'broken_dep.gd'), [
      'extends RefCounted',
      'func boom() -> void:',
      '\tvar arr = []',
      '\tvar cleared := arr[0]',
      '\tprint(cleared)',
    ].join('\n') + '\n');
    writeFileSync(join(project, 'tests', 'dynamic_dep_test.gd'), [
      'extends FlightDeckTest',
      'func test_dynamic_broken_dep() -> void:',
      '\tvar dep_script = load("res://broken_dep.gd")',
      '\tvar dep = dep_script.new()',
      '\tassert_true(dep != null)',
    ].join('\n') + '\n');
    const brokenReport = join(project, '.gdeck', 'reports', 'broken.json');
    const brokenRun = runCli(['unit', project, '--output', brokenReport, '--timeout', '30'], env);
    assert.notEqual(brokenRun.status, 0);
    assert.match(brokenRun.stdout, /Cases:\s+3\/4/, brokenRun.stdout + brokenRun.stderr);
    assert.match(brokenRun.stdout, /Cannot infer the type of "cleared"/, brokenRun.stdout + brokenRun.stderr);
    assert.match(brokenRun.stdout, /test_dynamic_broken_dep/, brokenRun.stdout + brokenRun.stderr);
    const brokenData = JSON.parse(readFileSync(brokenReport, 'utf8'));
    assert.equal(brokenData.summary.passed, 3);
    assert.equal(brokenData.summary.failed, 1);
    const failedCase = brokenData.cases.find((c) => c.name === 'test_dynamic_broken_dep');
    assert.equal(failedCase.passed, false);
    assert.equal(failedCase.failure_kind, 'compile_error');
    rmSync(join(project, 'tests', 'dynamic_dep_test.gd'));
    rmSync(join(project, 'broken_dep.gd'));

    // Item 5b: real Godot 4.7.2 UndoRedo leak attributed by --isolate-leaks!
    writeFileSync(join(project, 'tests', 'gamma_test.gd'), 'extends FlightDeckTest\nfunc test_gamma() -> void:\n\tassert_true(true)\n');
    writeFileSync(join(project, 'tests', 'leaker_test.gd'), [
      'extends FlightDeckTest',
      'func test_undo_redo_leak() -> void:',
      '\tvar undo := UndoRedo.new()',
      '\tassert_true(undo != null)',
    ].join('\n') + '\n');
    const leakRun = runCli(['unit', project, '--isolate-leaks', '--timeout', '45'], env, 60000);
    assert.notEqual(leakRun.status, 0);
    assert.match(leakRun.stdout, /Leak attribution \(--isolate-leaks\):/, leakRun.stdout + leakRun.stderr);
    assert.match(leakRun.stdout, /Suspect file\(s\): res:\/\/tests\/leaker_test\.gd/, leakRun.stdout + leakRun.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('real Godot 4.7.2: probe.capture_checkpoint publishes multi-stage named PNG manifest', { skip: !godot || process.platform === 'win32', timeout: 60000 }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-checkpoints-godot-')));
  const project = join(root, 'project');
  const isolatedHome = join(root, 'home');
  const env = {
    HOME: isolatedHome,
    XDG_DATA_HOME: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome,
    XDG_CACHE_HOME: isolatedHome,
  };
  try {
    mkdirSync(join(project, 'qa'), { recursive: true });
    mkdirSync(isolatedHome, { recursive: true });
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n[application]\nconfig/name="GDeck Checkpoints"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n[node name="Root" type="Node2D"]\n[node name="Rect" type="ColorRect" parent="."]\noffset_right = 64.0\noffset_bottom = 64.0\ncolor = Color(0.2, 0.4, 0.8, 1)\n');
    const init = runCli(['init', project], env);
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const check = runCli(['check', project, '--timeout', '30'], env);
    assert.equal(check.status, 0, check.stdout + check.stderr);

    writeFileSync(join(project, 'qa', 'checkpoint_fixture.gd'), [
      'extends Node',
      'var _probe: Node',
      'var _step := 0',
      'func gdeck_setup(probe: Node) -> void:',
      '\t_probe = probe',
      'func _process(_delta: float) -> void:',
      '\tif _probe == null:',
      '\t\treturn',
      '\t_step += 1',
      '\tif _step == 3:',
      '\t\t_probe.capture_checkpoint("close_view")',
      '\telif _step == 6:',
      '\t\t_probe.capture_checkpoint("strategic_view")',
    ].join('\n') + '\n');

    const configPath = join(project, '.gdeck', 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.godotPath = godot;
    config.profiles.multi = { frames: 12, seed: 42, fixtureAdapter: 'res://qa/checkpoint_fixture.gd', userArgs: [] };
    writeFileSync(configPath, JSON.stringify(config, null, 2));

    const output = join(project, '.gdeck', 'captures', 'views.png');
    const capture = runCli(['capture', 'multi', project, '--output', output, '--timeout', '30'], env, 45000);
    assert.equal(capture.status, 0, capture.stdout + capture.stderr);
    assert.match(capture.stdout, /Checkpoints: 2/);
    assert.match(capture.stdout, /close_view/);
    assert.match(capture.stdout, /strategic_view/);

    const closePath = join(project, '.gdeck', 'captures', 'views--close_view.png');
    const strategicPath = join(project, '.gdeck', 'captures', 'views--strategic_view.png');
    for (const file of [output, closePath, strategicPath]) {
      assert.equal(existsSync(file), true, `expected PNG to exist: ${file}`);
      const bytes = readFileSync(file);
      assert.ok(bytes.length > 24 && bytes.subarray(0, 8).equals(PNG_MAGIC), `expected valid PNG: ${file}`);
    }
    const reportLine = capture.stdout.split('\n').find((line) => line.includes('Report:'));
    assert.ok(reportLine, capture.stdout);
    const reportPath = reportLine.replace(/^.*Report:\s*/, '').trim();
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.captures.length, 2);
    assert.equal(report.captures[0].label, 'close_view');
    assert.equal(report.captures[0].path, closePath);
    assert.equal(report.captures[1].label, 'strategic_view');
    assert.equal(report.captures[1].path, strategicPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('real Godot 4.7.2: cold GLB extraction settles before sealing and check restores resource-loading UI plugins', { skip: !godot, timeout: 60000 }, async () => {
  const { createVerificationSnapshot, removeVerificationSnapshot, assertVerificationSnapshotInputs } = await import('../cli/verification-snapshot.mjs');
  const { resolveVerificationPlan } = await import('../cli/verification-plan.mjs');
  const { generateInvocationIdentity } = await import('../cli/evidence-contract.mjs');
  const { ERROR_PATTERN } = await import('../cli/tool-context.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdeck-glb-cold-')));
  const project = join(root, 'project');
  let snapshot;
  try {
    mkdirSync(join(project, '.gdeck'), { recursive: true });
    const settings = 'config_version=5\n[application]\nconfig/name="Cold GLB UI"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n';
    writeFileSync(join(project, 'project.godot'), settings);
    writeFileSync(join(project, '.gdeck/config.json'), JSON.stringify({ godotPath: godot, verificationProfiles: { fast: { check: true, unit: false } } }));
    writeFileSync(join(project, 'make_png.gd'), 'extends SceneTree\nfunc _initialize():\n\tvar image = Image.create(2, 2, false, Image.FORMAT_RGBA8)\n\timage.fill(Color.GREEN)\n\timage.save_png("res://seed.png")\n\tquit()\n');
    const generate = spawnSync(godot, ['--headless', '--path', project, '--script', 'res://make_png.gd'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(generate.status, 0, generate.stdout + generate.stderr);
    const png = readFileSync(join(project, 'seed.png'));
    rmSync(join(project, 'make_png.gd'));
    rmSync(join(project, 'seed.png'));

    const geometry = Buffer.alloc(60);
    [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1].forEach((n, i) => geometry.writeFloatLE(n, i * 4));
    const binary = Buffer.concat([geometry, png, Buffer.alloc((4 - png.length % 4) % 4)]);
    const gltf = {
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' }],
      buffers: [{ byteLength: binary.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }, { buffer: 0, byteOffset: 60, byteLength: png.length }],
      images: [{ name: 'leaf_cluster', bufferView: 2, mimeType: 'image/png' }], textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    };
    const json = Buffer.from(JSON.stringify(gltf).padEnd(Math.ceil(JSON.stringify(gltf).length / 4) * 4, ' '));
    const header = Buffer.alloc(20);
    header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + json.length + binary.length, 8);
    header.writeUInt32LE(json.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
    const chunk = Buffer.alloc(8); chunk.writeUInt32LE(binary.length, 0); chunk.writeUInt32LE(0x004e4942, 4);
    writeFileSync(join(project, 'model.glb'), Buffer.concat([header, json, chunk, binary]));
    const initial = spawnSync(godot, ['--headless', '--path', project, '--import'], { encoding: 'utf8', timeout: 20000 });
    assert.equal(initial.status, 0, initial.stdout + initial.stderr);
    assert.doesNotMatch(initial.stdout + initial.stderr, ERROR_PATTERN);
    assert.match(readFileSync(join(project, 'model.glb.import'), 'utf8'), /gltf\/embedded_image_handling=1/);
    const extracted = readFileSync(join(project, 'model_leaf_cluster.png'));
    // This is the project as authored by an editor. Snapshot creation drops its import cache/sidecars.
    mkdirSync(join(project, 'addons/ui'), { recursive: true });
    writeFileSync(join(project, 'addons/ui/plugin.cfg'), '[plugin]\nname="Resource UI"\ndescription="Cold import regression"\nauthor="GDeck"\nversion="1"\nscript="plugin.gd"\n');
    writeFileSync(join(project, 'addons/ui/plugin.gd'), '@tool\nextends EditorPlugin\nvar panel\nfunc _enter_tree():\n\tpanel = preload("panel.gd").new()\n\tadd_control_to_bottom_panel(panel, "Texture")\nfunc _exit_tree():\n\tremove_control_from_bottom_panel(panel)\n\tpanel.queue_free()\n');
    // Exercise a resource -> extracted texture dependency from the panel callback.
    writeFileSync(join(project, 'preview.tres'), '[gd_resource type="AtlasTexture" load_steps=2 format=3]\n[ext_resource type="Texture2D" path="res://model_leaf_cluster.png" id="1"]\n[resource]\natlas = ExtResource("1")\n');
    writeFileSync(join(project, 'addons/ui/panel.gd'), '@tool\nextends Control\nfunc _ready():\n\tvar resource = load("res://preview.tres")\n\tassert(resource != null and resource.atlas != null)\n\tprint("GDECK_UI_TEXTURE_LOADED")\n');
    const original = `${settings}\n[editor_plugins]\nenabled=PackedStringArray("res://addons/ui/plugin.cfg")\n`;
    writeFileSync(join(project, 'project.godot'), original);
    const plan = resolveVerificationPlan({ project, verificationProfile: 'fast', timeoutSeconds: 30, invocationIdentity: generateInvocationIdentity() });
    snapshot = await createVerificationSnapshot(plan);
    assert.equal(readFileSync(join(snapshot.project, 'project.godot'), 'utf8'), original);
    assert.deepEqual(readFileSync(join(snapshot.project, 'model_leaf_cluster.png')), extracted);
    assertVerificationSnapshotInputs(plan, snapshot.project);
    const sidecar = readFileSync(join(snapshot.project, 'model_leaf_cluster.png.import'), 'utf8');
    const texturePath = sidecar.match(/^path="res:\/\/(.*\.ctex)"$/m)?.[1];
    assert.ok(texturePath && existsSync(join(snapshot.project, texturePath)), sidecar);
    const check = runCli(['check', snapshot.project, '--timeout', '20'], {}, 30000);
    assert.equal(check.status, 0, check.stdout + check.stderr);
    // The CLI hides clean editor output; inspect a direct editor check for proof of the callback.
    const editor = spawnSync(godot, ['--headless', '--path', snapshot.project, '--editor', '--quit'], { encoding: 'utf8', timeout: 20000 });
    assert.equal(editor.status, 0, editor.stdout + editor.stderr);
    assert.doesNotMatch(editor.stdout + editor.stderr, ERROR_PATTERN);
    assert.match(editor.stdout, /GDECK_UI_TEXTURE_LOADED/);
    assertVerificationSnapshotInputs(plan, snapshot.project);
  } finally {
    removeVerificationSnapshot(snapshot);
    rmSync(root, { recursive: true, force: true });
  }
});
