// la medida automática de un backend (backend-verifier.ts): cuándo mide, cuántas veces y de una en una; y el motivo con
// el que se anuncia un codex encendido en la config que no se puede ofrecer, de «sin medir» a verificado.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { BackendVerifier, needsMeasure, verifyOffReason, VERIFY_MAX_ATTEMPTS, VERIFY_RETRY_MS } from '../src/backends/backend-verifier.js';
import { CodexDriver } from '../src/backends/codex/codex-driver.js';
import { CODEX_GATES } from '../src/backends/codex/verify/codex-gates.js';
import { GATE_VERDICT, type GateOutcome, type GateVerdict } from '../src/backends/codex/verify/codex-gate-verdict.js';
import { VERIFY_CACHE_BACKEND, VERIFY_RECORD_VERSION, verifyHarnessId, verifyKey, writeVerifyCache } from '../src/backends/codex/verify/codex-verify.js';
import { DriverRegistry } from '../src/backends/driver-registry.js';
import { binarySha256 } from '../src/conformance/cli-binary.js';
import { hostOs } from '../src/conformance/conformance-cache.js';
import { ClaudeDriver } from '../src/backends/claude/claude-driver.js';
import { ptraceScope } from '../src/ptrace-scope.js';
import { writeFakeCodex } from './fakes/fake-codex.js';

const outcome = (id: string, verdict: GateVerdict): GateOutcome => ({ id, title: id, verdict, reason: '', checks: [], observations: [] });
const noop = async (): Promise<void> => {};

test('mide una vez por binario; lo que no se pudo medir se repite tras la espera y con tope; otro binario empieza de cero', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  let now = 0;
  let launched = 0;
  const v = new BackendVerifier('codex', async () => { launched += 1; throw new Error('muere'); }, () => now);
  const first = v.request('a', noop);
  assert.equal(v.verifying, true);
  assert.equal(v.request('a', noop), null, 'en curso');
  await first;
  assert.equal(v.verifying, false);
  assert.equal(v.request('a', noop), null, 'aún en la espera');
  for (let i = 1; i < VERIFY_MAX_ATTEMPTS; i++) {
    now += VERIFY_RETRY_MS;
    await v.request('a', noop);
  }
  now += VERIFY_RETRY_MS;
  assert.equal(v.request('a', noop), null, 'tope');
  assert.equal(launched, VERIFY_MAX_ATTEMPTS);
  await v.request('b', noop);
  assert.equal(launched, VERIFY_MAX_ATTEMPTS + 1);
});

test('dos backends no miden a la vez', async (t) => {
  t.mock.method(console, 'log', () => {});
  let live = 0;
  let most = 0;
  const launch = async (): Promise<void> => {
    most = Math.max(most, ++live);
    await new Promise((r) => setTimeout(r, 5));
    live -= 1;
  };
  await Promise.all(['codex', 'opencode'].map((b) => new BackendVerifier(b, launch).request('k', noop)));
  assert.equal(most, 1);
});

test('cuándo hace falta medir y con qué motivo se queda apagado', () => {
  const results = (...v: GateVerdict[]): GateOutcome[] => v.map((x, i) => outcome(`G${i + 1}`, x));
  const { pass, fail, error } = GATE_VERDICT;
  assert.deepEqual([null, results(pass), results(pass, fail), results(fail, error)].map(needsMeasure), [true, false, false, true]);
  assert.equal(verifyOffReason(null, true, []), 'verifying');
  assert.equal(verifyOffReason(null, false, []), 'unverified');
  assert.equal(verifyOffReason(results(fail, error, fail), false, []), 'verify_failed:G1,G3');
  assert.equal(verifyOffReason(results(pass, error), false, []), 'verify_error:G2');
  assert.equal(verifyOffReason(results(pass), false, ['token_isolation']), 'missing:token_isolation');
});

let root = '';
const saved = { home: process.env.DUCKHUNT_RUNNER_HOME, path: process.env.PATH };
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-verifier-test-'));
  process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  writeFakeCodex(bin);
  process.env.PATH = `${bin}${path.delimiter}${saved.path}`;
});
after(() => {
  process.env.PATH = saved.path;
  if (saved.home === undefined) delete process.env.DUCKHUNT_RUNNER_HOME;
  else process.env.DUCKHUNT_RUNNER_HOME = saved.home;
  fs.rmSync(root, { recursive: true, force: true });
});

test('codex encendido y sin medir: se anuncia sin soporte mientras se mide solo y, al pasar, se ofrece; sin daemon no mide', async (t) => {
  t.mock.method(console, 'log', () => {});
  const facts = { hasAws: false, bypassPermissions: false };
  const on = (): unknown => ({ codex: { mode: 'on' } });
  let finish = noop;
  let launched = 0;
  const launch = (): Promise<void> => new Promise((resolve) => {
    launched += 1;
    finish = async () => {
      const bin = fs.realpathSync(path.join(root, 'bin', 'codex'));
      const key = verifyKey(driver.version!, await binarySha256(bin), hostOs(), verifyHarnessId());
      writeVerifyCache(key, { v: VERIFY_RECORD_VERSION, backend: VERIFY_CACHE_BACKEND, cli: { version: key.version, sha256: key.sha256 }, os: key.os, harness: key.harness, at: 1, results: CODEX_GATES.map((g) => outcome(g.id, GATE_VERDICT.pass)), notes: [] });
      resolve();
    };
  });
  const driver = new CodexDriver(on, launch);
  const registry = new DriverRegistry([new ClaudeDriver(), driver]);
  const codex = () => registry.announce(facts as never)?.find((b) => b.id === 'codex');
  await driver.detect();
  assert.deepEqual(codex(), { id: 'codex', version: driver.version, capabilities: [], attestations: [], unsupported: 'unverified' });
  assert.equal(launched, 0, 'sin keepVerified (un comando de la cli) no mide');
  assert.equal(registry.find('codex'), null, 'anunciarlo no lo enciende');

  registry.keepVerified();
  assert.equal(codex()?.unsupported, 'verifying');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(launched, 1);
  await finish();
  while (codex()?.unsupported === 'verifying') await new Promise((r) => setTimeout(r, 5));
  if (process.platform !== 'linux' || Number(ptraceScope()) >= 1) {
    assert.equal(codex()?.unsupported, undefined);
    assert.ok(registry.find('codex'));
  } else assert.equal(codex()?.unsupported, 'missing:token_isolation');
  assert.equal(launched, 1, 'con su registro no se repite');
  assert.equal(new DriverRegistry([new ClaudeDriver(), new CodexDriver(() => ({ codex: { mode: 'shadow' } }), launch)]).announce(facts as never), null, 'en sombra, nada');
});
