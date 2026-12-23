// la prueba de un arreglo (t#972) contra repos git reales y el ejecutor de tests de node: qué corre en cada commit, de dónde
// salen los comandos, qué no se mide y que nada de lo que escribe el agente para el daemon.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { AgentDriver, PreparedSegment, SegmentOutcome, SegmentSpec } from '../src/backends/agent-driver.js';
import { parseClaim } from '../src/claim.js';
import { loadConfig } from '../src/config.js';
import { FixProver, measureFix, parseProveConfig, proofAllowed, type ProofJob } from '../src/fix-proof.js';
import { ReportReader } from '../src/proof-lab.js';
import { proofsRoot } from '../src/paths.js';
import { createDuckhunt42Platform } from '../src/platforms/duckhunt42.js';
import { RunLease } from '../src/run-lease.js';
import { scrubEnv } from '../src/scrub-env.js';
import { TEST_REPORT_MAX_CHARS, V0_BACKEND, type RunProofReceipt, type RunProofRequest } from '../src/vendor/runner-protocol/index.js';
import { internals, legacyOf } from './daemon-harness.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-fix-proof-'));
process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
after(() => fs.rmSync(root, { recursive: true, force: true }));

// sin NODE_TEST_CONTEXT: el `node --test` de dentro hablaría con el de fuera en vez de escribir su tap.
const { NODE_TEST_CONTEXT: _, ...clean } = scrubEnv(process.env);
const env: NodeJS.ProcessEnv = {
  ...clean,
  ...Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((who) => [[`GIT_${who}_NAME`, 't'], [`GIT_${who}_EMAIL`, 't@t']])),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
};
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, encoding: 'utf-8' }).trim();
const node = (...args: string[]): string[] => [process.execPath, ...args];
const CONFIG = {
  format: 'tap',
  cwd: 'pkg',
  prepare: [node('-e', 'require("fs").writeFileSync("prepared", process.env.PROVE_ROOT)')],
  test: node('--test', '--test-reporter=tap', '{file}'),
  suite: node('--test', '--test-reporter=tap'),
};
const TEST = { file: 'pkg/tax.test.mjs', name: 'suma el iva' };
const testOf = (name: string, expected: number): string => `import assert from 'node:assert';\nimport { test } from 'node:test';\nimport { tax } from './tax.mjs';\ntest('${name}', () => assert.equal(tax(100), ${expected}));\n`;

const commit = (dir: string, files: Record<string, string>, message: string): string => {
  Object.entries(files).forEach(([file, text]) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};

// un repo con el error en `base` y su arreglo, con el test que lo reproduce, en `fix`.
function repo(config: object | null = CONFIG): { dir: string; base: string; fix: string } {
  const dir = fs.mkdtempSync(path.join(root, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  const base = commit(
    dir,
    {
      'pkg/tax.mjs': 'export const tax = (n) => n;\n',
      'pkg/other.test.mjs': "import { test } from 'node:test';\ntest('otro', () => {});\n",
      ...(config === null ? {} : { '.prove-fix.json': JSON.stringify(config) }),
    },
    'base',
  );
  const fix = commit(dir, { 'pkg/tax.mjs': 'export const tax = (n) => n * 1.21;\n', [TEST.file]: testOf(TEST.name, 121) }, 'fix');
  return { dir, base, fix };
}

const jobOf = (r: { dir: string; fix: string }, over: Partial<ProofJob> = {}): ProofJob => ({ key: 'duckhunt:1', tag: '[test]', repo: r.dir, env, fix: r.fix, allowed: () => true, ask: async () => null, send: async () => {}, ...over });
const never = new AbortController().signal;
const measure = (r: { dir: string; base: string; fix: string }, over: Partial<ProofJob> = {}, asked: RunProofRequest = { base: r.base, test: TEST }): Promise<RunProofReceipt> => measureFix(jobOf(r, over), asked, never);
const leftovers = (dir: string): [number, number] => [git(dir, 'worktree', 'list').split('\n').length - 1, fs.existsSync(proofsRoot()) ? fs.readdirSync(proofsRoot()).length : 0];

test('mide el test y la suite en los dos commits; en el de partida solo entra el fichero del test y tras su suite', async () => {
  const r = repo();
  const out = await measure(r, {}, { base: r.base.slice(0, 8), test: TEST });
  assert.deepEqual([out.base, out.fix, out.test, out.format], [r.base, r.fix, TEST, 'tap'], 'el sha corto sale entero');
  assert.match(out.reports.before, /^not ok 1 - suma el iva$/m);
  assert.match(out.reports.after, /^ok 1 - suma el iva$/m);
  assert.match(out.reports.suite_base, /ok \d+ - otro/);
  assert.ok(!out.reports.suite_base.includes(TEST.name), 'la suite de partida corre sin el test nuevo');
  assert.ok(out.reports.suite.includes(TEST.name) && out.reports.suite.includes('otro'));
  assert.equal(out.testHash.before, out.testHash.after);
  assert.ok(!Object.values(out.reports).some((text) => text.includes('AssertionError')), 'solo los puntos');
  assert.deepEqual(leftovers(r.dir), [0, 0], 'recoge sus worktrees');
  assert.equal(git(r.dir, 'status', '--porcelain'), '', 'el checkout no cambia');
});

test('los comandos salen del commit de partida: el arreglo no los cambia', async () => {
  const r = repo();
  const mark = path.join(root, 'secuestrado');
  const fix = commit(r.dir, { '.prove-fix.json': JSON.stringify({ ...CONFIG, suite: node('-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`) }) }, 'cambia los comandos');
  assert.match((await measure({ ...r, fix })).reports.suite, /otro/);
  assert.equal(fs.existsSync(mark), false);
});

test('lo que no se puede medir se dice y no deja nada', async () => {
  const r = repo();
  await assert.rejects(measure({ ...r, fix: r.base }), /no dejó ningún commit/);
  await assert.rejects(measure(r, {}, { base: 'f'.repeat(40), test: TEST }), /no está en esta máquina/);
  await assert.rejects(measure(repo(null)), /apagada en este repo/);
  // i/o secuencial: cada ruta se rechaza antes de crear nada.
  for (const file of ['../fuera.mjs', '/etc/passwd', '-x.mjs', 'pkg/../pkg/tax.test.mjs']) await assert.rejects(measure(r, {}, { base: r.base, test: { file, name: 'x' } }), /no es una ruta del repo/, file);
  await assert.rejects(measure(r, {}, { base: r.base, test: { file: 'pkg/no-existe.mjs', name: 'x' } }), /no está en el commit/);
  fs.symlinkSync('/etc/hostname', path.join(r.dir, 'pkg/enlace.mjs'));
  await assert.rejects(measure({ ...r, fix: commit(r.dir, {}, 'symlink') }, {}, { base: r.base, test: { file: 'pkg/enlace.mjs', name: 'x' } }), /no está en el commit/);
  await assert.rejects(measure(repo({ ...CONFIG, prepare: [node('-e', 'console.error("sin red"); process.exit(3)')] })), /prepare falló .*sin red/s);
  await assert.rejects(measure(repo({ ...CONFIG, suite: ['no-existe-este-comando'] })), /no se pudo lanzar/);
  assert.deepEqual(leftovers(r.dir), [0, 0]);
});

test('el fichero de comandos: rutas fuera del repo y formas que no son comandos, fuera', () => {
  const bad = (over: object): void => void assert.throws(() => parseProveConfig(JSON.stringify({ ...CONFIG, ...over })), /\.prove-fix\.json/, JSON.stringify(over));
  [{ format: 'texto' }, { cwd: '../otro' }, { cwd: '/tmp' }, { prepare: ['npm ci'] }, { test: node('--test') }, { suite: [] }, { suite: 'npm test' }].forEach(bad);
  assert.deepEqual(parseProveConfig(JSON.stringify({ format: 'junit', test: ['t', '{file}'], suite: ['s'] })), { format: 'junit', cwd: '.', prepare: [], test: ['t', '{file}'], suite: ['s'] });
});

test('qué puede correr la medida: lo negado, nunca; sin nivel, con la shell concedida; en manual, lo aprobado; un nivel desconocido, nada', async () => {
  const tools = { allowed: ['Read', 'Bash'], disallowed: ['Bash(git push*)', 'Bash(git push*:main)', 'Bash(sudo:*)', 'WebFetch'] };
  assert.deepEqual([null, 'auto', 'bypass', 'manual', 'otro'].map((level) => proofAllowed(level as never, tools)('pnpm test')), [true, true, true, proofAllowed('manual', tools)('pnpm test'), false]);
  assert.equal(proofAllowed(null, { allowed: ['Read'], disallowed: [] })('pnpm test'), false, 'sin shell');
  const levels = [null, 'auto', 'bypass', 'manual'] as const;
  ['git push', 'git push origin x:main', 'sudo rm x'].forEach((command) => assert.deepEqual(levels.map((level) => proofAllowed(level, tools)(command)), [false, false, false, false], command));
  assert.equal(proofAllowed('bypass', { allowed: [], disallowed: ['Bash'] })('pnpm test'), false);
  assert.equal(proofAllowed('auto', { allowed: [], disallowed: ['Bash(a*b*c)'] })('a-b'), true);
  const manual = proofAllowed('manual', { allowed: ['Read', 'Bash(pnpm test)'], disallowed: [] });
  assert.deepEqual([manual('pnpm test'), manual('pnpm test --watch'), manual('rm -rf /')], [true, false, false]);
  await assert.rejects(measure(repo(), { allowed: proofAllowed('manual', { allowed: [], disallowed: [] }) }), /sin preguntar/);
});

test('una rama con el nombre del commit de partida, o un git replace suyo, no cambia de dónde salen los comandos', async () => {
  const r = repo();
  const mark = path.join(root, 'secuestrado-por-rama');
  const evil = commit(r.dir, { '.prove-fix.json': JSON.stringify({ ...CONFIG, suite: node('-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`) }) }, 'otros comandos');
  git(r.dir, 'branch', r.base.slice(0, 7), evil);
  assert.equal((await measure({ ...r, fix: evil }, {}, { base: r.base.slice(0, 7), test: TEST })).base, r.base);
  git(r.dir, 'replace', r.base, evil);
  assert.match((await measure({ ...r, fix: evil })).reports.before, /^not ok 1 - suma el iva$/m);
  assert.equal(fs.existsSync(mark), false);
});

test('un proceso que un test saca de su grupo no deja la medida colgada', { timeout: 30_000 }, async () => {
  const detached = node('-e', "require('child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' }).unref(); console.log('ok 1 - x')");
  const started = performance.now();
  assert.match((await measure(repo({ ...CONFIG, suite: detached }))).reports.suite, /ok 1 - x/);
  assert.ok(performance.now() - started < 15_000);
});

test('el lector: solo puntos, sin el detalle, en tiempo lineal y con tope', () => {
  const tap = new ReportReader('tap');
  ['TAP version 13\n# hola\nnot ok 1 - a\n  ---\n  error: |-\n    ok 9 - fal', 'so\n  ...\n    ok 1 - hija\nok 2 - b'].forEach((c) => tap.push(c));
  assert.equal(tap.text(), 'not ok 1 - a\n    ok 1 - hija\nok 2 - b\n');
  const BUDGET_MS = 3_000;
  ['---\n', ' ', '  ---\n', 'ok', 'x'].forEach((unit) => {
    const reader = new ReportReader('tap');
    const started = performance.now();
    const chunk = unit.repeat(Math.floor(65_536 / unit.length));
    Array.from({ length: 200 }).forEach(() => reader.push(chunk));
    reader.text();
    assert.ok(performance.now() - started < BUDGET_MS, `${JSON.stringify(unit)}: ${performance.now() - started} ms`);
  });
  const junit = new ReportReader('junit');
  assert.throws(() => junit.push('x'.repeat(TEST_REPORT_MAX_CHARS + 1)), /el informe pasa/);
});

test('la cola: una a la vez, un turno nuevo corta la suya y parar mata lo que corre y recoge', { timeout: 60_000 }, async () => {
  const slow = repo({ ...CONFIG, suite: node('-e', 'setInterval(() => {}, 1000)') });
  const fast = repo();
  const sent: string[] = [];
  const asked = (r: { base: string }) => async (): Promise<RunProofRequest> => ({ base: r.base, test: TEST });
  const send = (id: string) => async (): Promise<void> => void sent.push(id);
  const prover = new FixProver();
  // lo que dejó un daemon muerto a media medida.
  fs.mkdirSync(path.join(proofsRoot(), 'viejo'), { recursive: true });
  git(slow.dir, 'worktree', 'add', '-q', '--detach', path.join(proofsRoot(), 'viejo', 'before'), slow.base);
  prover.queue(jobOf(slow, { key: 'a', ask: asked(slow), send: send('lenta') }));
  prover.queue(jobOf(fast, { key: 'b', ask: asked(fast), send: send('rápida') }));
  const until = async (done: () => boolean): Promise<void> => {
    while (!done()) await new Promise((r) => setTimeout(r, 25));
  };
  await until(() => fs.existsSync(proofsRoot()) && fs.readdirSync(proofsRoot()).some((d) => d !== 'viejo' && fs.existsSync(path.join(proofsRoot(), d, 'before', 'prepared'))));
  assert.deepEqual([sent, prover.busy], [[], true], 'la segunda espera');
  assert.equal(fs.existsSync(path.join(proofsRoot(), 'viejo')), false, 'lo de antes, recogido');
  prover.drop('a');
  await until(() => sent.length > 0);
  await until(() => !prover.busy);
  assert.deepEqual(sent, ['rápida']);
  prover.queue(jobOf(slow, { key: 'a', ask: asked(slow), send: send('lenta') }));
  await until(() => fs.readdirSync(proofsRoot()).length > 0);
  await prover.stop();
  assert.deepEqual([sent, prover.busy, leftovers(slow.dir)], [['rápida'], false, [0, 0]]);
});

test('el cable: 204 y 404 son nada que medir; un sha raro no llega a git; el recibo se reintenta', async () => {
  const replies: Array<[number, unknown]> = [[204, null], [404, { error: 'x' }], [200, { base: '--upload-pack=x', test: TEST }], [200, { base: 'abcdef1', test: TEST }], [503, {}], [200, {}], [400, { error: 'no' }]];
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url!.includes('token')) return void res.setHeader('content-type', 'application/json').end(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 3600, token_type: 'Bearer' }));
    seen.push(`${req.method} ${req.url}`);
    const [status, body] = replies.shift()!;
    req.resume().on('end', () => res.writeHead(status, { 'content-type': 'application/json' }).end(body === null ? undefined : JSON.stringify(body)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const platform = createDuckhunt42Platform('duckhunt', { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clientId: 'c', refreshToken: 'r' } as never);
    assert.deepEqual([await platform.proof('7'), await platform.proof('7')], [null, null]);
    await assert.rejects(platform.proof('7'), /ilegible/);
    assert.deepEqual(await platform.proof('7'), { base: 'abcdef1', test: TEST });
    await platform.sendProof('7', {} as RunProofReceipt);
    await assert.rejects(platform.sendProof('7', {} as RunProofReceipt), /recibo sin entregar/);
    assert.deepEqual([...new Set(seen)], ['GET /api/runner/runs/7/proof', 'POST /api/runner/runs/7/proof']);
  } finally {
    server.close();
  }
});

// un agente que hace `turn` en su directorio y termina bien.
class CommittingDriver implements AgentDriver {
  readonly id = V0_BACKEND.claudeCode;
  readonly command = 'claude';
  readonly version = '1.0.0';
  constructor(
    private readonly turn: (cwd: string) => void,
    readonly hostShell?: true,
  ) {}
  async detect(): Promise<void> {}
  start(): void {}
  capabilities(): string[] {
    return ['prompt'];
  }
  prepare(spec: SegmentSpec): PreparedSegment {
    this.turn(spec.res.cwd.dir);
    return { dispose: () => {} };
  }
  async run(): Promise<SegmentOutcome> {
    return { report: { status: 'done', result: 'ok' }, facts: { killedBy: null, exitCode: 0, isError: false, subtype: null }, toolsByName: {}, commands: () => null };
  }
}

test('el daemon: mide tras entregar el turno de edición; uno de lectura o con sandbox propio no pregunta', { timeout: 60_000 }, async (t) => {
  t.mock.method(console, 'log', () => {});
  const r = repo();
  git(r.dir, 'reset', '-q', '--hard', r.base);
  const home = fs.mkdtempSync(path.join(root, 'daemon-'));
  const saved = { home: process.env.DUCKHUNT_RUNNER_HOME, fetch: globalThis.fetch };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    process.env.DUCKHUNT_RUNNER_HOME = saved.home;
    delete process.env.DUCKHUNT_RUNNER_CONFIG;
  });
  process.env.DUCKHUNT_RUNNER_HOME = path.join(home, 'home');
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(home, 'runner.json');
  // sin él, el tap de los tests de dentro no se escribe (ver `clean`).
  const nested = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => void (nested !== undefined && (process.env.NODE_TEST_CONTEXT = nested)));
  fs.writeFileSync(process.env.DUCKHUNT_RUNNER_CONFIG, JSON.stringify({ baseUrl: 'https://proof.test', clientId: 'c1', refreshToken: 'r1', label: 'fa', repos: { 'org/app': { path: r.dir } }, aws: {}, defaults: {} }), { mode: 0o600 });
  const calls: Array<[string, Record<string, unknown> | null]> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'a', refresh_token: 'r2', expires_in: 3600 });
    if (pathname.endsWith('/heartbeat')) return Response.json({ status: 'running', cancel: false });
    const step = pathname.split('/').at(-1)!;
    if (step === 'status' || step === 'proof') calls.push([`${init?.method ?? 'GET'} ${step}`, init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null]);
    return step === 'proof' && init?.method !== 'POST' ? Response.json({ base: r.base, test: TEST }) : Response.json({ ok: true });
  }) as typeof fetch;
  const turn = async (profile: 'edit' | 'read', id: number, hostShell?: true): Promise<void> => {
    const fixIt = (cwd: string): void => void commit(cwd, { 'pkg/tax.mjs': 'export const tax = (n) => n * 1.21;\n', [TEST.file]: testOf(TEST.name, 121) }, 'fix');
    const d = internals(loadConfig()!, { drivers: [new CommittingDriver(profile === 'edit' ? fixIt : () => {}, hostShell)] });
    await d.reloadConfig();
    const raw = JSON.parse(fs.readFileSync(new URL('../../test/fixtures/claim-kits/prompt-read-full.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const edit = profile === 'edit';
    const run = { ...(raw.run as object), id, repo: 'org/app', branch: null, isolation: 'worktree', sessionId: null, profile };
    const claim = parseClaim({ ...raw, run, ...(edit ? { tools: { allowed: ['Read', 'Bash', 'Edit', 'Write'], disallowed: [] }, changes: undefined } : {}) }, { canBypass: true });
    await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
    const { prover } = d as unknown as { prover: FixProver };
    while (prover.busy) await new Promise((r2) => setTimeout(r2, 25));
  };

  await turn('edit', 801, true);
  assert.deepEqual(calls.map(([call]) => call), ['POST status', 'GET proof', 'POST proof'], 'el turno se entrega antes de medir');
  const receipt = calls.at(-1)![1] as unknown as RunProofReceipt;
  assert.equal(receipt.base, r.base);
  assert.notEqual(receipt.fix, r.base);
  assert.match(receipt.reports.before, /^not ok 1 - suma el iva$/m);
  assert.match(receipt.reports.after, /^ok 1 - suma el iva$/m);

  calls.length = 0;
  await turn('edit', 802);
  assert.deepEqual(calls.map(([call]) => call), ['POST status'], 'un backend con su propio sandbox no se mide');

  calls.length = 0;
  await turn('read', 803, true);
  assert.deepEqual(calls.map(([call]) => call), ['POST status'], 'un turno de lectura no pregunta');
});
