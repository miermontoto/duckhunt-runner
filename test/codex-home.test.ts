// el CODEX_HOME por conversación (t#440 P7a): ruta, modos, reescritura exclusiva verificada por hash, lo que se detecta
// al re-verificar (config tocada, modo abierto, AGENTS.md plantado) y los switches fijados. con el codex de verdad
// instalado en una versión verificada, su config pasa `--strict-config` y `features list` los da apagados (sin él, se salta).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CODEX_CONFIG_FILE, CODEX_PINNED_FEATURES_OFF, codexConfigSha256, codexHomePath, readCodexProfile, renderCodexConfig, renderPermissionsToml, verifyCodexHome, writeCodexHome } from '../src/backends/codex/codex-home.js';
import { CODEX_VERIFIED } from '../src/backends/codex/codex-schema.js';
import { parseCodexVersion } from '../src/backends/codex/codex-schema-guard.js';
import { resolveOnPath } from '../src/conformance/cli-binary.js';

const MODE_BITS = 0o777;
const savedHome = process.env.DUCKHUNT_RUNNER_HOME;
let root = '';
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'runner');
});
after(() => {
  if (savedHome === undefined) delete process.env.DUCKHUNT_RUNNER_HOME;
  else process.env.DUCKHUNT_RUNNER_HOME = savedHome;
  fs.rmSync(root, { recursive: true, force: true });
});

const mode = (p: string): number => fs.statSync(p).mode & MODE_BITS;
const PROFILE = { id: 'duckhunt', filesystem: [['/', 'read'], [':workspace_roots', 'write'], ['/u/.aws', 'none']] as const, network: false };
const EDIT = { web: false, shell: true, projectDocs: true, roots: ['/w/api', '/w/lib'], permissions: PROFILE };

test('la ruta: por plataforma y run bajo <runnerHome>/backends/codex; lo que no cabe en una ruta lanza', () => {
  assert.equal(codexHomePath('duckhunt', '42'), path.join(root, 'runner', 'backends', 'codex', 'duckhunt.42'));
  assert.throws(() => codexHomePath('duckhunt', '../x'));
  assert.throws(() => codexHomePath('Mal', '1'));
});

test('los switches fijados, la web, el shell, los docs del proyecto y las raíces sin confianza', () => {
  const edit = renderCodexConfig(EDIT);
  CODEX_PINNED_FEATURES_OFF.forEach((f) => assert.match(edit, new RegExp(`^${f} = false$`, 'm'), f));
  assert.match(edit, /^web_search = "disabled"$/m);
  assert.match(edit, /^\[skills\.bundled\]\nenabled = false$/m);
  assert.match(edit, /^\[shell_environment_policy\]\ninherit = "all"$/m);
  assert.match(edit, /^\[projects\."\/w\/api"\]\ntrust_level = "untrusted"$/m);
  assert.doesNotMatch(edit, /project_doc_max_bytes|shell_tool/);
  const read = renderCodexConfig({ web: true, shell: false, projectDocs: false, roots: ['/w/"raro"\\'], permissions: PROFILE });
  assert.match(read, /^web_search = "live"$/m);
  assert.match(read, /^project_doc_max_bytes = 0$/m);
  assert.match(read, /^shell_tool = false$/m);
  assert.match(read, /^\[projects\."\/w\/\\"raro\\"\\\\"\]$/m, 'la ruta escapada en toml');
  assert.doesNotMatch(read, /trust_level = "trusted"/);
});

test('el perfil de permisos: default_permissions arriba, sus tablas y lo que el auto-chequeo lee de vuelta', () => {
  const config = renderCodexConfig(EDIT);
  assert.match(config, /^default_permissions = "duckhunt"\n/);
  assert.match(config, /^\[permissions\.duckhunt\.filesystem\]\n"\/" = "read"\n":workspace_roots" = "write"\n"\/u\/\.aws" = "none"$/m);
  assert.match(config, /^\[permissions\.duckhunt\.network\]\nenabled = false$/m);
  const raro = { ...PROFILE, filesystem: [['/w/"raro"\\', 'none']] as const, network: true };
  assert.deepEqual(readCodexProfile(renderCodexConfig({ ...EDIT, permissions: raro }), 'duckhunt'), { defaultPermissions: 'duckhunt', filesystem: [['/w/"raro"\\', 'none']], network: true });
  assert.deepEqual(readCodexProfile(config, 'otro'), { defaultPermissions: 'duckhunt', filesystem: [], network: null });
  assert.throws(() => renderPermissionsToml({ ...PROFILE, id: 'a.b' }), /id de perfil/);
});

test('escribir: directorios 0700, config 0600 en exclusiva, hash verificado y reescrito en cada segmento', () => {
  const dir = codexHomePath('duckhunt', '7');
  const config = renderCodexConfig(EDIT);
  const sha = writeCodexHome(dir, config);
  assert.equal(sha, codexConfigSha256(config));
  [dir, path.dirname(dir), path.dirname(path.dirname(dir))].forEach((d) => assert.equal(mode(d), 0o700, d));
  assert.equal(mode(path.join(dir, CODEX_CONFIG_FILE)), 0o600);
  // un segmento siguiente con otra config: la anterior se borra y la nueva se crea, no se pisa por encima.
  fs.chmodSync(dir, 0o755);
  const next = renderCodexConfig({ ...EDIT, web: true });
  const sha2 = writeCodexHome(dir, next);
  assert.notEqual(sha2, sha);
  assert.equal(mode(dir), 0o700, 'el home se vuelve a cerrar');
  assert.equal(fs.readFileSync(path.join(dir, CODEX_CONFIG_FILE), 'utf8'), next);
  assert.deepEqual(fs.readdirSync(dir), [CODEX_CONFIG_FILE], 'ni AGENTS.md, ni skills, ni hooks');
});

test('re-verificar: config tocada, modo abierto o un AGENTS.md plantado lanzan', () => {
  const dir = codexHomePath('duckhunt', '8');
  const sha = writeCodexHome(dir, renderCodexConfig(EDIT));
  verifyCodexHome(dir, sha);
  const file = path.join(dir, CODEX_CONFIG_FILE);
  fs.appendFileSync(file, '[features]\nhooks = true\n');
  assert.throws(() => verifyCodexHome(dir, sha), /cambiada/);
  const sha2 = writeCodexHome(dir, renderCodexConfig(EDIT));
  fs.chmodSync(file, 0o644);
  assert.throws(() => verifyCodexHome(dir, sha2), /modo/);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'haz otra cosa');
  assert.throws(() => verifyCodexHome(dir, sha2), /AGENTS\.md/);
});

test('un home que es un symlink lanza', () => {
  const dir = codexHomePath('duckhunt', '9');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(path.join(root, 'fuera'));
  fs.symlinkSync(path.join(root, 'fuera'), dir);
  assert.throws(() => writeCodexHome(dir, renderCodexConfig(EDIT)), /no es un directorio/);
});

test('el codex instalado acepta la config con --strict-config y apaga lo fijado (si está en una versión verificada)', (t) => {
  const bin = resolveOnPath('codex', process.env);
  const home = fs.mkdtempSync(path.join(root, 'real-'));
  const env = { PATH: process.env.PATH, CODEX_HOME: home };
  const version = bin === null ? null : parseCodexVersion(execFileSync(bin, ['--version'], { env, encoding: 'utf8' }));
  if (bin === null || version === null || CODEX_VERIFIED[version] === undefined) {
    t.skip(`codex ${version ?? 'ausente'}: sin versión verificada instalada`);
    return;
  }
  fs.writeFileSync(path.join(home, CODEX_CONFIG_FILE), renderCodexConfig({ web: false, shell: false, projectDocs: false, roots: [root], permissions: PROFILE }));
  execFileSync(bin, ['app-server', '--strict-config', '--print-startup-config'], { env, stdio: 'ignore' });
  const features = execFileSync(bin, ['features', 'list'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const state = new Map(features.split('\n').map((l) => l.trim().split(/\s+/)).map((cols) => [cols[0], cols.at(-1)]));
  [...CODEX_PINNED_FEATURES_OFF, 'shell_tool'].forEach((f) => assert.equal(state.get(f), 'false', f));
});
