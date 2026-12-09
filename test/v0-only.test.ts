// una máquina solo de otras plataformas (0.49.0): sin las claves de duckhunt el daemon arranca si hay una plataforma v0
// vinculada y no supervisa duckhunt (ni su cable, ni el pool, ni sus actualizaciones, ni sus comandos de repos); un
// `login` lo da de alta en caliente. sin ninguna de las dos, `start` dice cómo vincular una. con duckhunt, todo como
// antes. y `setup <url> --as [id]`, `status` y `logout` en esa máquina. el arranque de punta a punta contra un server
// v0 de verdad está en platform-v0.test.ts.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { configPath, loadConfig, loadDaemonConfig, splitConfig } from '../src/config.js';
import { LEGACY_PLATFORM_ID } from '../src/paths.js';
import { CLAIM_RESULT, PROTOCOL, type ClaimResult } from '../src/platforms/platform.js';
import type { RepoCommandResult } from '../src/repo-commands.js';
import { UPDATE_MODE, type SelfUpdater } from '../src/self-update.js';
import type { RunnerBlock } from '../src/server-state.js';
import { parseSetupArgs } from '../src/setup.js';
import { internals, type DaemonInternals } from './daemon-harness.js';
import { fakeFactories, IDLE, type FakePlatform } from './fake-platform.js';
import { SPANISH_ENV } from './locale.js';

const execFileP = promisify(execFile);
const INDEX_JS = fileURLToPath(new URL('../src/index.js', import.meta.url));
const ENGLISH_ENV: Readonly<Record<string, string>> = { LC_ALL: '', LC_MESSAGES: '', LANG: 'C.UTF-8' };
const NEXT = '9.9.9';
const REPO = 'org/api';
const LEGACY = { baseUrl: 'https://duckhunt.test', clientId: 'c1', refreshToken: 'r1' };
const V0 = { protocol: PROTOCOL.v0, credential: { baseUrl: 'https://plataforma.test', clientId: 'b1', refreshToken: 'rb' } };
let root = '';

const writeConfig = (cfg: object): void =>
  fs.writeFileSync(configPath(), JSON.stringify({ label: 'fa', repos: {}, aws: {}, defaults: { maxConcurrent: 1 }, version: 2, ...cfg }), { mode: 0o600 });

const block = (over: Partial<RunnerBlock> = {}): RunnerBlock => ({ id: 1, name: null, paused: false, accepts: 'all', maxSlots: null, update: null, ...over });
const idleWith = (runner: RunnerBlock, state: string | null = null): ClaimResult => ({ kind: CLAIM_RESULT.idle, said: { state, runner }, commandsPending: false });
const unmap: ClaimResult = { ...IDLE, commandsPending: true };

const settle = async (): Promise<void> => {
  // i/o secuencial: unas vueltas del event loop para que respondan las promesas en cadena.
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

interface Harness {
  d: DaemonInternals;
  calls: string[];
  acks: RepoCommandResult[];
  // la plataforma falsa `id`, que pide quitar REPO del mapa en cuanto su claim avisa de comandos.
  fake(id: string): FakePlatform;
}

// daemon con plataformas falsas de los dos protocolos y un updater falso que anota lo que hace.
function harness(t: TestContext): Harness {
  const { factories, created } = fakeFactories([PROTOCOL.duckhunt42, PROTOCOL.v0]);
  const calls: string[] = [];
  const acks: RepoCommandResult[] = [];
  const updater: SelfUpdater = { mode: UPDATE_MODE.detached, verify: async (v) => void calls.push(`verify ${v}`), restart: async (mode, v) => void calls.push(`restart ${mode} ${v}`) };
  const d = internals(loadDaemonConfig()!, { factories, updater });
  const fake = (id: string): FakePlatform => {
    const p = created.get(id)!;
    t.mock.method(p, 'commands', async () => [{ id: 1, action: 'unmap', repo: REPO, candidateId: null }]);
    t.mock.method(p, 'ackCommands', async (results: RepoCommandResult[]) => void acks.push(...results));
    return p;
  };
  return { d, calls, acks, fake };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-v0-only-'));
});

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(dir, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('config: sin duckhunt basta una plataforma v0 vinculada; sin ninguna, `start` dice cómo vincular una', () => {
  writeConfig({ platforms: { beta: V0 } });
  const cfg = loadDaemonConfig()!;
  assert.equal(splitConfig(cfg).credential, null);
  assert.ok(!('baseUrl' in cfg) && !('clientId' in cfg) && !('refreshToken' in cfg));
  assert.throws(() => loadConfig(), /config incompleta/, 'lo que no es el daemon sigue pidiendo la de duckhunt');
  [{}, { platforms: { beta: { ...V0, credential: undefined } } }, { platforms: { beta: { protocol: PROTOCOL.duckhunt42, trusted: true, credential: V0.credential } } }].forEach((other) => {
    writeConfig(other);
    assert.throws(() => loadDaemonConfig(), /setup <url> --as <id>/, JSON.stringify(other));
  });
  writeConfig({ ...LEGACY, platforms: { beta: V0 } });
  assert.deepEqual(splitConfig(loadDaemonConfig()!).credential, LEGACY);
});

test('daemon sin duckhunt: solo la v0, el pool de la config, ni actualizaciones ni comandos de repos; un `login` da de alta duckhunt en caliente', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  writeConfig({ repos: { [REPO]: { path: path.join(root, 'api') } }, platforms: { beta: V0 } });
  const h = harness(t);
  assert.equal(h.d.supervisors.size, 0, 'sin credencial de duckhunt no hay cable duckhunt-42');
  await h.d.reloadConfig();
  assert.deepEqual([...h.d.supervisors.keys()], ['beta']);
  const beta = h.d.supervisors.get('beta')!;
  const fake = h.fake('beta');
  assert.equal(fake.protocol, PROTOCOL.v0);
  // una petición de actualizar o un tope de slots que dijera otra plataforma no cuentan: son de duckhunt.
  fake.claims = [idleWith(block({ maxSlots: 4, update: { version: NEXT } }), 'updating'), unmap];
  await h.d.pollOnce(beta);
  await h.d.pollOnce(beta);
  await h.d.pollOnce(beta);
  await settle();
  assert.deepEqual(h.calls, []);
  assert.equal(h.d.stopping, false);
  assert.ok(fake.announces.every((a) => a.slots === 1 && !a.capabilities.includes('remote_slots') && !a.capabilities.includes('self_update')));
  assert.deepEqual(h.acks, [{ id: 1, ok: false, error: `este runner solo acepta cambios de repos de ${LEGACY_PLATFORM_ID}` }]);
  assert.deepEqual(Object.keys(h.d.cfg.repos), [REPO]);
  // `login` de duckhunt con el daemon en marcha: su cable nace en la próxima vuelta, como el de cualquier plataforma.
  writeConfig({ ...LEGACY, repos: { [REPO]: { path: path.join(root, 'api') } }, platforms: { beta: V0 } });
  await h.d.reloadConfig();
  assert.deepEqual([...h.d.supervisors.keys()], ['beta', LEGACY_PLATFORM_ID]);
  assert.equal(h.fake(LEGACY_PLATFORM_ID).protocol, PROTOCOL.duckhunt42);
  assert.equal(h.d.supervisors.get('beta'), beta, 'la v0 sigue con su supervisor');
});

test('con duckhunt, lo de siempre: su cable desde el arranque, el pool que fija, solo sus comandos de repos y su actualización', async (t) => {
  t.mock.method(console, 'log', () => {});
  writeConfig({ ...LEGACY, repos: { [REPO]: { path: path.join(root, 'api') } }, platforms: { beta: V0 } });
  const h = harness(t);
  assert.deepEqual([...h.d.supervisors.keys()], [LEGACY_PLATFORM_ID], 'duckhunt desde el constructor');
  await h.d.reloadConfig();
  assert.deepEqual([...h.d.supervisors.keys()], [LEGACY_PLATFORM_ID, 'beta']);
  const legacy = h.d.supervisors.get(LEGACY_PLATFORM_ID)!;
  const fake = h.fake(LEGACY_PLATFORM_ID);
  fake.claims = [idleWith(block({ maxSlots: 3 })), unmap];
  await h.d.pollOnce(legacy);
  await h.d.pollOnce(legacy);
  await h.d.pollOnce(legacy);
  await settle();
  assert.ok(fake.announces[0]!.capabilities.includes('remote_slots') && fake.announces[0]!.capabilities.includes('self_update'));
  assert.equal(fake.announces.at(-1)!.slots, 3, 'el pool que fija duckhunt');
  assert.deepEqual(h.acks, [{ id: 1, ok: true }]);
  assert.deepEqual(h.d.cfg.repos, {});
  fake.claims = [idleWith(block({ maxSlots: 3, update: { version: NEXT } }), 'updating')];
  await h.d.pollOnce(legacy);
  await settle();
  assert.deepEqual(h.calls, [`verify ${NEXT}`, `restart detached ${NEXT}`]);
  assert.deepEqual([h.d.stopping, h.d.exitCode], [true, 0]);
});

// la cli en un proceso aparte, con un PATH sin claude, aws ni codex (status no mira los de esta máquina).
async function cli(args: string[], env: Readonly<Record<string, string>>): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = path.join(root, 'empty-bin');
  fs.mkdirSync(bin, { recursive: true });
  return execFileP(process.execPath, [INDEX_JS, ...args], { env: { ...process.env, ...env, PATH: bin } }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err: { code: number; stdout: string; stderr: string }) => err,
  );
}

const lines = (text: string): string[] => text.split('\n');

test('cli sin duckhunt: `status` enseña la plataforma con su server, `logout` dice cuáles hay y `start` sin ninguna, cómo vincular una', async () => {
  writeConfig({ platforms: { beta: V0 } });
  const en = await cli(['status'], ENGLISH_ENV);
  assert.equal(en.code, 0, en.stderr);
  [
    'runner:     fa',
    'platform:   beta → https://plataforma.test (client b1)',
    'on beta: no data (the daemon has not claimed with this credential yet)',
    "model:      the one your platform asks for in each run; if none, the cli's default",
    'slots:      1 run(s) at a time (defaults.maxConcurrent)',
  ].forEach((line) => assert.ok(lines(en.stdout).includes(line), `${line}\n---\n${en.stdout}`));
  assert.ok(!/^(server|machine|update|map):/m.test(en.stdout), 'nada de lo que solo es de duckhunt');
  const es = await cli(['status'], SPANISH_ENV);
  ['plataforma: beta → https://plataforma.test (client b1)', 'en beta: sin datos (el daemon aún no ha reclamado con esta credencial)', 'modelo:     el que pida tu plataforma en cada run; si no pide ninguno, el default del cli'].forEach((line) =>
    assert.ok(lines(es.stdout).includes(line), `${line}\n---\n${es.stdout}`),
  );
  const platforms = await cli(['status', '--platforms'], ENGLISH_ENV);
  assert.match(platforms.stdout, /^beta · agent-runner\/0 · https:\/\/plataforma\.test · credential yes$/m);
  assert.ok(!platforms.stdout.includes(`${LEGACY_PLATFORM_ID} ·`), 'un duckhunt que nunca se vinculó no sale');
  const logout = await cli(['logout'], ENGLISH_ENV);
  assert.match(logout.stdout, /^no credential in .*: nothing to unpair\npaired platforms: beta\. unpair one with `duckhunt-runner logout <id>`$/m);
  writeConfig({});
  const start = await cli(['start'], ENGLISH_ENV);
  assert.equal(start.code, 1);
  assert.match(start.stderr, /incomplete config in .*: no duckhunt credential and no paired platform: .*`duckhunt-runner setup <url> --as <id>`/);
});

test('cli con duckhunt: `status` dice lo de siempre, en español con un locale `es`', async () => {
  writeConfig({ ...LEGACY, platforms: { beta: V0 } });
  const es = await cli(['status'], SPANISH_ENV);
  [
    'servidor:   https://duckhunt.test',
    'runner:     fa (client c1)',
    'en duckhunt: sin datos (el daemon aún no ha reclamado con esta credencial)',
    'modelo:     el que pida duckhunt en cada run; si no pide ninguno, el default del cli',
    'slots:      1 run(s) a la vez (defaults.maxConcurrent)',
    'actualizar: también desde duckhunt si el daemon sabe reiniciarse solo (lanzado con npx, en su servicio o sin otro supervisor)',
    'mapa:       también desde duckhunt (quitar repos, elegir carpeta)',
    'claude:     NO encontrado en el PATH',
    'repos:      ninguno mapeado (`repos discover <dir>`)',
    'avisos:     ninguno',
    'cuentas aws: ninguna mapeada (`aws add <account-id> <profile>`)',
  ].forEach((line) => assert.ok(lines(es.stdout).includes(line), `${line}\n---\n${es.stdout}`));
  assert.ok(!es.stdout.includes('plataforma:'), 'las otras plataformas, en `status --platforms`');
});

test('setup <url> --as [id]: la url es obligatoria, el id opcional (el de su issuer) y sin repos que mapear; sin --as, el de siempre', () => {
  assert.deepEqual(parseSetupArgs(['https://jevi.mier.info', '--as', 'jevi']), { baseUrl: 'https://jevi.mier.info', yes: false, platform: { id: 'jevi', trusted: false } });
  assert.deepEqual(parseSetupArgs(['jevi.mier.info/', 'portatil', '--as', '--trusted', '-y', '--no-service', '--no-repos', '--no-browser']), {
    baseUrl: 'https://jevi.mier.info',
    yes: true,
    name: 'portatil',
    service: false,
    platform: { id: null, trusted: true },
  });
  assert.deepEqual(parseSetupArgs(['--as', 'http://127.0.0.1:4000']).platform, { id: null, trusted: false }, 'una url tras --as no es el id');
  assert.equal(parseSetupArgs(['--as', 'dev', 'http://127.0.0.1:4000']).baseUrl, 'http://127.0.0.1:4000', 'http solo en loopback');
  [['--as', 'jevi'], ['portatil', '--as'], ['jevi.test', '--as', 'jevi', '--repos', '~/dev'], ['jevi.test', '--trusted']].forEach((args) =>
    assert.throws(() => parseSetupArgs(args), /setup <url> --as \[id\]/, args.join(' ')),
  );
  assert.throws(() => parseSetupArgs(['http://jevi.test', '--as', 'jevi']), /https/);
  assert.deepEqual(parseSetupArgs(['dh.example.com']), { baseUrl: 'https://dh.example.com', yes: false });
});
