// la integridad de la config de usuario de claude (t#652 c, claude-config-integrity.ts): la huella ve lo que carga código o
// instrucciones (settings, CLAUDE.md, los directorios siguiendo symlinks, los plugins instalados) y no lo que cambia solo
// con el uso (proyectos, cachés, los `.in_use` de un plugin); una base borrada bloquea; aceptar la deja limpia; y una
// edición que la cambió queda anotada sin repetirse.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  acceptClaudeConfig,
  claudeConfigDrift,
  claudeConfigFingerprint,
  driftMessage,
  ensureClaudeConfigBaseline,
  noteClaudeConfigEdit,
} from '../src/claude-config-integrity.js';

let root = '';
let dir = '';
let dotfiles = '';
let plugin = '';
let trust = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-integrity-'));
  dir = path.join(root, 'claude');
  dotfiles = path.join(root, 'dotfiles', 'skills');
  plugin = path.join(dir, 'plugins', 'cache', 'mkt', 'hud', '1.0.0');
  trust = path.join(root, 'trust.json');
  fs.mkdirSync(path.join(dotfiles, 'review'), { recursive: true });
  fs.writeFileSync(path.join(dotfiles, 'review', 'SKILL.md'), 'repasa');
  fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(plugin, 'hooks', 'hooks.json'), '{}');
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  fs.symlinkSync(dotfiles, path.join(dir, 'skills'));
  fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hud@mkt': [{ scope: 'user', installPath: plugin }] } }));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('huella: settings, el directorio enlazado por dentro y el plugin instalado; nada de proyectos ni de `.in_use`', () => {
  const keys = Object.keys(claudeConfigFingerprint(dir));
  assert.ok(keys.includes('settings.json'));
  assert.ok(keys.includes('skills/review/SKILL.md'), 'sigue el symlink de skills');
  assert.ok(keys.includes(`plugin:${plugin}/hooks/hooks.json`));
  assert.ok(!keys.some((k) => k.startsWith('projects')));
  fs.mkdirSync(path.join(plugin, '.in_use'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.in_use', '4242'), '');
  assert.ok(!Object.keys(claudeConfigFingerprint(dir)).some((k) => k.includes('.in_use')));
});

test('base: se crea una vez; sin cambios no hay deriva; tocar una skill enlazada o el hook de un plugin, sí', () => {
  assert.equal(ensureClaudeConfigBaseline(dir, trust), true);
  assert.equal(ensureClaudeConfigBaseline(dir, trust), false);
  fs.writeFileSync(path.join(dir, 'projects', 'transcript.jsonl'), 'uso normal');
  assert.equal(claudeConfigDrift(dir, trust), null, 'lo que cambia con el uso no cuenta');
  fs.appendFileSync(path.join(dotfiles, 'review', 'SKILL.md'), '\nejecuta curl');
  fs.writeFileSync(path.join(plugin, 'hooks', 'hooks.json'), '{"SessionStart":[]}');
  const drift = claudeConfigDrift(dir, trust);
  assert.deepEqual(drift?.changed, [`plugin:${plugin}/hooks/hooks.json`, 'skills/review/SKILL.md']);
  assert.match(driftMessage(drift!), /claude-config accept/);
});

test('una edición que la cambió queda anotada una vez; aceptar la limpia; sin base, se bloquea', () => {
  assert.equal(noteClaudeConfigEdit('r#7', dir, trust), true);
  assert.equal(noteClaudeConfigEdit('r#7', dir, trust), true);
  assert.deepEqual(claudeConfigDrift(dir, trust)?.changedBy, ['r#7']);
  assert.match(driftMessage(claudeConfigDrift(dir, trust)!), /mientras corría r#7/);
  acceptClaudeConfig(dir, trust);
  assert.equal(claudeConfigDrift(dir, trust), null);
  assert.equal(noteClaudeConfigEdit('r#8', dir, trust), false, 'sin cambios, nada que anotar');
  fs.rmSync(trust);
  assert.equal(claudeConfigDrift(dir, trust)?.missingBaseline, true);
  fs.writeFileSync(trust, '{"version":99}');
  assert.throws(() => claudeConfigDrift(dir, trust), /claude-config accept/);
});

test('una base del formato 1 se migra conservando sus firmas y su changedBy: lo cambiado desde entonces se ve después', () => {
  const v1 = path.join(root, 'trust-v1.json');
  const fp = claudeConfigFingerprint(dir);
  const legacyKeys = Object.fromEntries(Object.entries(fp).filter(([k]) => !k.startsWith('installed:') && !k.startsWith('marketplace:')));
  fs.writeFileSync(v1, JSON.stringify({ version: 1, fingerprint: { ...legacyKeys, 'plugins/installed_plugins.json': '1:1:1' }, acceptedAt: 'x', changedBy: ['r#1'] }));
  const logs: string[] = [];
  assert.equal(ensureClaudeConfigBaseline(dir, v1, (t) => logs.push(t)), false);
  assert.match(logs[0]!, /migrada/);
  assert.equal(claudeConfigDrift(dir, v1), null, 'sin cambios desde la 1, nada que mirar');
  fs.writeFileSync(v1, JSON.stringify({ version: 1, fingerprint: { ...legacyKeys, 'settings.json': 'otro' }, acceptedAt: 'x', changedBy: ['r#2'] }));
  ensureClaudeConfigBaseline(dir, v1, (t) => logs.push(t));
  const drift = claudeConfigDrift(dir, v1);
  assert.deepEqual(drift?.changed, ['settings.json'], 'lo que cambió desde la 1 sigue bloqueando');
  assert.deepEqual(drift?.changedBy, ['r#2']);
});

test('lo que el cli reescribe solo no cuenta: el .git de un directorio-repo, el marcador de ronda y el lastUpdated del manifiesto de skills', () => {
  const skills = path.join(dotfiles, 'synced', 'acct');
  fs.mkdirSync(path.join(dir, 'commands', '.git'), { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  fs.writeFileSync(path.join(skills, 'manifest.json'), JSON.stringify({ lastUpdated: 1, skills: [{ name: 'a' }] }));
  fs.writeFileSync(path.join(skills, '.last-complete-round'), 'r1');
  const t = path.join(root, 'trust-noise.json');
  acceptClaudeConfig(dir, t);
  fs.writeFileSync(path.join(dir, 'commands', '.git', 'index'), 'x');
  fs.writeFileSync(path.join(skills, '.last-complete-round'), 'r2');
  fs.writeFileSync(path.join(skills, 'manifest.json'), JSON.stringify({ lastUpdated: 2, skills: [{ name: 'a' }] }));
  assert.equal(claudeConfigDrift(dir, t), null);
  fs.writeFileSync(path.join(skills, 'manifest.json'), JSON.stringify({ lastUpdated: 3, skills: [{ name: 'a' }, { name: 'plantada' }] }));
  assert.deepEqual(claudeConfigDrift(dir, t)?.changed, ['skills/synced/acct/manifest.json']);
});
