// el despertador (t#934): la escucha (cursor, server anterior, cortes, uno que no espera, credencial muerta, parada), el
// aviso que llega con el poll a media vuelta, lo que hace el daemon con cada motivo y el cable (GET /wake).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { configPath, loadConfig, type RunnerConfig } from '../src/config.js';
import { RunnerDaemon } from '../src/daemon.js';
import { Duckhunt42Platform } from '../src/platforms/duckhunt42.js';
import { HttpTransport } from '../src/platforms/http-transport.js';
import { PlatformRejectedError, type WakeSignal } from '../src/platforms/platform.js';
import { PLATFORM_STATE, PlatformSupervisor, type SupervisorHooks } from '../src/platforms/supervisor.js';
import { listenForWakes, type WakeTimers } from '../src/platforms/wake-listener.js';
import { RunLease } from '../src/run-lease.js';
import { legacyOf, type DaemonInternals } from './daemon-harness.js';
import { FakePlatform, fakeFactories, IDLE } from './fake-platform.js';
import { replayBody, writeFakeClaude } from './fakes/fake-claude.js';

const FAST: WakeTimers = { waitMs: 100, retryMs: 10, unsupportedMs: 10 };
const credential = { baseUrl: 'https://duckhunt.test', clientId: 'c1', refreshToken: 'r1' };
const cfg: RunnerConfig = { ...credential, label: 'fa', repos: {}, aws: {}, defaults: { maxConcurrent: 1 } };
const realFetch = globalThis.fetch;
const realPath = process.env.PATH;
let root = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-wake-'));
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(root, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
  fs.writeFileSync(configPath(), JSON.stringify(cfg), { mode: 0o600 });
  // el daemon no arranca sin el cli: uno falso, que en ci no hay otro.
  writeFakeClaude(root, replayBody([]));
  process.env.PATH = `${root}${path.delimiter}${realPath ?? ''}`;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
after(() => {
  process.env.PATH = realPath;
  fs.rmSync(root, { recursive: true, force: true });
});

const until = async (ok: () => boolean): Promise<void> => {
  const deadline = Date.now() + 3_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('no llegó a tiempo');
    await new Promise((r) => setTimeout(r, 2));
  }
};

// una escucha sobre respuestas en orden; agotadas, la última espera cuelga hasta la parada.
function listening(answers: (WakeSignal | null | Error)[]) {
  const seen = { cursors: [] as number[], notified: [] as WakeSignal[], rejected: 0, failed: [] as string[] };
  const abort = new AbortController();
  const done = listenForWakes(
    {
      wake: async (cursor, _waitMs, signal) => {
        seen.cursors.push(cursor);
        const next = answers.shift();
        if (next === undefined) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cortado')), { once: true }));
        if (next instanceof Error) throw next;
        return next;
      },
      alive: () => true,
      notify: (s) => seen.notified.push(s),
      rejected: () => seen.rejected++,
      failed: (message) => seen.failed.push(message),
    },
    abort.signal,
    FAST,
  );
  return { seen, abort, done };
}

test('escucha: cada espera sale con el cursor de la anterior y solo avisa si hay algo', async () => {
  const work = { cursor: 5, work: true, stop: false };
  const stop = { cursor: 9, work: false, stop: true };
  const l = listening([work, stop]);
  await until(() => l.seen.cursors.length === 3);
  l.abort.abort();
  await l.done;
  assert.deepEqual(l.seen.cursors, [0, 5, 9]);
  assert.deepEqual(l.seen.notified, [work, stop]);
  assert.deepEqual(l.seen.failed, []);
});

test('escucha: un server anterior y un corte se reintentan (el corte se avisa una vez) y conservan el cursor', async () => {
  const l = listening([{ cursor: 5, work: true, stop: false }, new Error('red'), new Error('red'), null]);
  await until(() => l.seen.cursors.length === 5);
  l.abort.abort();
  await l.done;
  assert.deepEqual(l.seen.cursors, [0, 5, 5, 5, 5]);
  assert.deepEqual(l.seen.failed, ['red']);
});

test('escucha: un server que responde en el acto sin avanzar no la deja girando', async () => {
  const same = { cursor: 5, work: true, stop: true };
  const l = listening([same, same, same]);
  await until(() => l.seen.cursors.length === 4);
  l.abort.abort();
  await l.done;
  assert.equal(l.seen.notified.length, 1);
  assert.deepEqual(l.seen.failed, ['responde sin esperar']);
});

test('escucha: la credencial muerta se avisa y termina', async () => {
  const l = listening([new PlatformRejectedError('ya no vale')]);
  await l.done;
  assert.equal(l.seen.rejected, 1);
});

test('supervisor: un aviso a media vuelta salta una sola espera', async () => {
  const sup = new PlatformSupervisor('beta', new FakePlatform('beta', credential), PLATFORM_STATE.active, {} as SupervisorHooks);
  sup.nudge();
  await sup.idle(60_000);
  let woke = false;
  const second = sup.idle(60_000).then(() => (woke = true));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(woke, false, 'la segunda espera');
  sup.nudge();
  await second;
});

// plataforma falsa con despertador: cada aviso lo suelta la prueba.
class WakingPlatform extends FakePlatform {
  beats: string[] = [];
  private cursor = 1;
  private release: ((s: WakeSignal) => void) | null = null;

  wake(_after: number, _waitMs: number, signal: AbortSignal): Promise<WakeSignal | null> {
    return new Promise((resolve, reject) => {
      this.release = resolve;
      signal.addEventListener('abort', () => reject(new Error('cortado')), { once: true });
    });
  }

  get waiting(): boolean {
    return this.release !== null;
  }

  ring(what: { work?: boolean; stop?: boolean }): void {
    const release = this.release!;
    this.release = null;
    release({ cursor: ++this.cursor, work: false, stop: false, ...what });
  }

  override async heartbeat(runId: string): Promise<{ stop: true; reason: string }> {
    this.beats.push(runId);
    return { stop: true, reason: 'cancelado' };
  }
}

test('daemon: con trabajo reclama ya; con una parada laten ya sus runs y el cancelado muere', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  let platform!: WakingPlatform;
  const { factories } = fakeFactories();
  const daemon = new RunnerDaemon(loadConfig()!, { factories: { ...factories, 'duckhunt-42': (id, c) => (platform = new WakingPlatform(id, c)) } });
  const running = daemon.run();
  try {
    await until(() => platform.waiting && platform.announces.length === 1);
    platform.claims = [IDLE];
    const before = Date.now();
    platform.ring({ work: true });
    await until(() => platform.announces.length === 2);
    assert.ok(Date.now() - before < 1_000, 'sin esperar al poll');

    const d = daemon as unknown as DaemonInternals;
    const lease = new RunLease('7');
    const heartbeat = d.startHeartbeat(legacyOf(d), lease, 60_000, {});
    legacyOf(d).leases.add(lease);
    await until(() => platform.waiting);
    platform.ring({ stop: true });
    assert.equal(await lease.killed, 'cancel');
    assert.deepEqual([platform.beats, platform.announces.length], [['7'], 2]);
    clearInterval(heartbeat);
    legacyOf(d).leases.delete(lease);
  } finally {
    daemon.stop();
    await running;
  }
});

test('cable: GET /wake con cursor y espera; 404 = un server anterior; un cuerpo ajeno es un fallo', async () => {
  const urls: string[] = [];
  const answers = [Response.json({ cursor: 7, work: true, stop: false }), new Response('', { status: 404 }), Response.json({ ok: true }), new Response('', { status: 502 })];
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/oauth/token')) return Response.json({ access_token: 'a1', refresh_token: 'r2', expires_in: 3600 });
    urls.push(String(input));
    return answers.shift()!;
  }) as typeof fetch;
  const platform = new Duckhunt42Platform('duckhunt', new HttpTransport(credential));
  const { signal } = new AbortController();
  assert.deepEqual(await platform.wake(3, 25_000, signal), { cursor: 7, work: true, stop: false });
  assert.equal(await platform.wake(3, 25_000, signal), null);
  await assert.rejects(platform.wake(3, 25_000, signal), /ilegible/);
  await assert.rejects(platform.wake(3, 25_000, signal));
  assert.equal(urls[0], 'https://duckhunt.test/api/runner/wake?after=3&wait=25000');
});
