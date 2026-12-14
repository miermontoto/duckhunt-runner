// los homes por conversación de los backends y sus tmp (t#440 P8, home-gc.ts): se listan por plataforma y se recogen
// como los adjuntos, con selectForRemoval.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { backendHomes, backendTmpDir, makeBackendTmpDir, removeBackendHomes } from '../src/backends/home-gc.js';
import { backendsRoot } from '../src/paths.js';
import { selectForRemoval } from '../src/resources/repo/gc.js';

let root = '';
const RUN_A = 'gc-test-a-1';
const RUN_B = 'gc-test-b-2';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-home-gc-'));
  process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
  ['duckhunt', 'otra'].forEach((p) => [RUN_A, RUN_B].forEach((r) => fs.mkdirSync(path.join(backendsRoot(), 'codex', `${p}.${r}`), { recursive: true })));
  fs.mkdirSync(path.join(backendsRoot(), 'verify-tmp'), { recursive: true });
});

after(() => {
  [RUN_A, RUN_B].forEach((r) => fs.rmSync(backendTmpDir('duckhunt', r), { recursive: true, force: true }));
  fs.rmSync(root, { recursive: true, force: true });
});

test('lista los homes y los tmp de la plataforma y recoge los de conversaciones cerradas', () => {
  const tmp = makeBackendTmpDir('duckhunt', RUN_A);
  assert.equal((fs.statSync(tmp).mode & 0o777), 0o700);
  const homes = backendHomes('duckhunt').filter((h) => h.runId === RUN_A || h.runId === RUN_B);
  assert.deepEqual(homes.map((h) => h.runId).sort(), [RUN_A, RUN_A, RUN_B]);
  // B sigue abierta; A no: sus dos dirs (home y tmp) se van, los de la otra plataforma se quedan.
  const removed = removeBackendHomes(selectForRemoval(homes, new Set([RUN_B]), Date.now()), '[test]');
  assert.equal(removed, 2);
  assert.ok(!fs.existsSync(tmp));
  assert.ok(fs.existsSync(path.join(backendsRoot(), 'codex', `duckhunt.${RUN_B}`)));
  assert.ok(fs.existsSync(path.join(backendsRoot(), 'codex', `otra.${RUN_A}`)));
});
