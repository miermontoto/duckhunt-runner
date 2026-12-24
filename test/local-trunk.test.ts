// buscar en un clon si el commit de un run entró en su tronco (local-trunk.ts), contra repos git reales: cómo casa, qué no se
// sabe, los reverts, que nada del repo se ejecuta y que una pregunta mal formada se ignora.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { configPath, loadConfig } from '../src/config.js';
import { answerLocalTrunk, LocalTrunkWatch, LOCAL_TRUNK_REFRESH_MS, parseLocalTrunkQuestions, type LocalTrunkSource } from '../src/local-trunk.js';
import { LEGACY_PLATFORM_ID, worktreesDir } from '../src/paths.js';
import { createDuckhunt42Platform } from '../src/platforms/duckhunt42.js';
import { scrubEnv } from '../src/scrub-env.js';
import type { LocalTrunkAnswer, LocalTrunkQuestion } from '../src/vendor/runner-protocol/index.js';
import { internals, legacyOf } from './daemon-harness.js';
import { fakeFactories, UNAVAILABLE } from './fake-platform.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-local-trunk-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const REPO = 'acme/tax';
const T0 = Date.UTC(2026, 0, 10);
const MINUTE = 60_000;
const at = (minute: number): number => T0 + minute * MINUTE;
// el turno del run: de la 10 a la 20.
const TURNS = [{ from: at(10), to: at(20) }];

class Repo {
  readonly dir = fs.mkdtempSync(path.join(root, 'repo-'));
  readonly start: string;

  constructor() {
    this.git(0, 'init', '-q', '-b', 'main');
    this.start = this.commit(0, { 'a.txt': 'uno\n' });
  }

  git(minute: number, ...args: string[]): string {
    const date = `@${at(minute) / 1000} +0000`;
    const who = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((w) => [[`GIT_${w}_NAME`, 't'], [`GIT_${w}_EMAIL`, 't@t'], [`GIT_${w}_DATE`, date]]));
    return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: this.dir, env: { ...scrubEnv(process.env), ...who }, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  }

  commit(minute: number, files: Record<string, string>, message = 'x'): string {
    Object.entries(files).forEach(([file, text]) => fs.writeFileSync(path.join(this.dir, file), text));
    this.git(minute, 'add', '-A');
    this.git(minute, 'commit', '-q', '-m', message);
    return this.git(minute, 'rev-parse', 'HEAD');
  }

  /** la rama del run, con dos commits suyos, y el tronco un commit más allá. */
  branch(): { first: string; head: string } {
    this.git(5, 'checkout', '-q', '-b', 'fix');
    const first = this.commit(11, { 'b.txt': 'dos\n' });
    const head = this.commit(12, { 'c.txt': 'tres\n' });
    this.git(13, 'checkout', '-q', 'main');
    this.commit(13, { 'd.txt': 'de otro\n' });
    return { first, head };
  }

  ask(head: string | null, rest: Partial<LocalTrunkQuestion> = {}): Promise<LocalTrunkAnswer> {
    return answerLocalTrunk({ runId: 1, repo: REPO, changedAt: 7, start: this.start, head, turns: TURNS, ...rest }, this.dir, scrubEnv(process.env), async () => null);
  }
}

test('su commit en el tronco: por avance rápido es él mismo; con fusión, la fusión que lo trajo y su hora', async () => {
  const r = new Repo();
  const own = r.commit(11, { 'b.txt': 'dos\n' });
  r.commit(30, { 'd.txt': 'después\n' });
  assert.deepEqual(await r.ask(own), { runId: 1, repo: REPO, changedAt: 7, result: 'landed', head: own, madeAt: at(11), landing: { match: 'ancestor', commit: own, branch: 'main', at: at(11) } });

  const m = new Repo();
  const { head } = m.branch();
  m.git(40, 'merge', '-q', '--no-ff', '--no-edit', 'fix');
  const merge = m.git(40, 'rev-parse', 'HEAD');
  m.commit(50, { 'e.txt': 'más\n' });
  assert.deepEqual((await m.ask(head)).landing, { match: 'ancestor', commit: merge, branch: 'main', at: at(40) });
});

test('rebasado: entran todos los suyos; con uno fuera, no ha entrado', async () => {
  const r = new Repo();
  const { first, head } = r.branch();
  r.git(40, 'cherry-pick', first);
  assert.equal((await r.ask(head)).result, 'not_landed', 'solo el primero');
  r.git(41, 'cherry-pick', head);
  const last = r.git(41, 'rev-parse', 'HEAD');
  const answer = await r.ask(head);
  assert.deepEqual([answer.result, answer.landing], ['landed', { match: 'rebased', commit: last, branch: 'main', at: at(41) }]);
});

test('aplastado: toda la rama en un commit; retocado al aplastar, no se reconoce', async () => {
  const r = new Repo();
  const { head } = r.branch();
  r.git(40, 'merge', '-q', '--squash', 'fix');
  const squash = r.commit(40, {});
  assert.deepEqual((await r.ask(head)).landing, { match: 'squashed', commit: squash, branch: 'main', at: at(40) });

  const edited = new Repo();
  const branch = edited.branch();
  edited.git(40, 'merge', '-q', '--squash', 'fix');
  edited.commit(40, { 'c.txt': 'retocado\n' });
  assert.equal((await edited.ask(branch.head)).result, 'not_landed');
});

test('un tronco que solo está en origin también vale; una rama cualquiera, no', async () => {
  const r = new Repo();
  const { head } = r.branch();
  r.git(14, 'branch', 'dev-login', head);
  assert.equal((await r.ask(head)).result, 'not_landed');
  r.git(14, 'update-ref', 'refs/remotes/origin/master', head);
  assert.equal((await r.ask(head)).landing?.branch, 'master');
});

test('lo que no se sabe: sin commitear, una fusión, un commit de fuera de sus turnos, uno que no está o un clon que falta', async () => {
  const r = new Repo();
  assert.equal((await r.ask(r.start)).result, 'uncommitted');
  assert.equal((await r.ask(r.start, { start: r.start.slice(0, 8) })).result, 'uncommitted', 'con el sha corto');
  const late = r.commit(45, { 'b.txt': 'de otro\n' });
  assert.equal((await r.ask(late)).result, 'foreign');
  r.git(5, 'checkout', '-q', '-b', 'side', r.start);
  r.commit(11, { 'z.txt': 'z\n' });
  r.git(15, 'merge', '-q', '--no-edit', 'main');
  assert.equal((await r.ask(r.git(15, 'rev-parse', 'HEAD'))).result, 'foreign', 'una fusión en su turno');
  assert.equal((await r.ask('a'.repeat(40))).result, 'missing');
  assert.equal((await r.ask(null)).result, 'missing', 'ni el server ni la máquina saben su commit');
  const asked = { runId: 1, repo: REPO, changedAt: 7, start: null, head: late, turns: TURNS };
  assert.equal((await answerLocalTrunk(asked, null, scrubEnv(process.env), async () => null)).result, 'missing');
  assert.equal((await answerLocalTrunk(asked, path.join(root, 'no-existe'), scrubEnv(process.env), async () => null)).result, 'missing');
});

test('un revert de lo suyo o de su fusión se ve; el de un commit de otro, no', async (t) => {
  await t.test('de uno de sus commits', async () => {
    const r = new Repo();
    const { first, head } = r.branch();
    const other = r.git(13, 'rev-parse', 'HEAD');
    r.git(40, 'merge', '-q', '--no-ff', '--no-edit', 'fix');
    r.git(50, 'revert', '--no-edit', other);
    assert.equal((await r.ask(head)).reverted, undefined);
    r.git(60, 'revert', '--no-edit', first);
    assert.deepEqual((await r.ask(head)).reverted, { commit: r.git(60, 'rev-parse', 'HEAD'), at: at(60) });
  });
  await t.test('del commit que lo aplastó', async () => {
    const r = new Repo();
    const { head } = r.branch();
    r.git(40, 'merge', '-q', '--squash', 'fix');
    r.commit(40, {});
    r.git(70, 'revert', '--no-edit', 'HEAD');
    assert.equal((await r.ask(head)).reverted?.at, at(70));
  });
});

test('nada del repo se ejecuta: ni hooks, ni fsmonitor, ni diff externo, ni textconv; y un plazo vencido es «failed»', async (t) => {
  t.mock.method(console, 'error', () => {});
  const r = new Repo();
  fs.writeFileSync(path.join(r.dir, '.gitattributes'), '* diff=evil\n');
  const { head } = r.branch();
  // fuera del repo: dentro entrarían en el commit aplastado.
  const outside = fs.mkdtempSync(path.join(root, 'evil-'));
  const [mark, script] = [path.join(outside, 'ran'), path.join(outside, 'evil.sh')];
  fs.writeFileSync(script, `#!/bin/sh\necho x >> '${mark}'\ncat "$1"\n`, { mode: 0o755 });
  r.git(40, 'merge', '-q', '--squash', 'fix');
  r.commit(40, {});
  Object.entries({ 'core.fsmonitor': script, 'diff.external': script, 'diff.evil.command': script, 'diff.evil.textconv': script, 'gpg.program': script, 'log.showSignature': 'true' }).forEach(([k, v]) => r.git(41, 'config', k, v));
  assert.equal((await r.ask(head)).landing?.match, 'squashed');
  assert.equal(fs.existsSync(mark), false);
  assert.equal((await answerLocalTrunk({ runId: 1, repo: REPO, changedAt: 7, start: r.start, head, turns: TURNS }, r.dir, scrubEnv(process.env), async () => null, 1)).result, 'failed');
});

test('una pregunta mal formada se ignora: ni refs, ni opciones, ni un repo o un id que no lo son', () => {
  const ok: LocalTrunkQuestion = { runId: 1, repo: REPO, changedAt: 1, start: 'a'.repeat(7), head: 'b'.repeat(40), turns: TURNS };
  const bad = [{ head: '--all' }, { head: 'main' }, { head: 'b'.repeat(7) }, { start: '--output=x' }, { runId: '../1' }, { runId: -1 }, { repo: 'x' }, { turns: 'x' }, { turns: [{ from: 'a', to: 1 }] }, { changedAt: null }].map((b) => ({ ...ok, ...b }));
  assert.deepEqual(parseLocalTrunkQuestions({ runs: [...bad, null, ok, { ...ok, start: null, head: null }] }), [ok, { ...ok, start: null, head: null }]);
  assert.deepEqual([parseLocalTrunkQuestions(null), parseLocalTrunkQuestions({ runs: 'x' })], [[], []]);
});

test('la vuelta: busca el HEAD del worktree de la conversación, contesta por tandas y no repite antes de tiempo', async (t) => {
  t.mock.method(console, 'log', () => {});
  const r = new Repo();
  r.git(5, 'worktree', 'add', '-q', '--detach', path.join(worktreesDir(r.dir, LEGACY_PLATFORM_ID), 'conv-9'), 'HEAD');
  const tree = path.join(worktreesDir(r.dir, LEGACY_PLATFORM_ID), 'conv-9');
  fs.writeFileSync(path.join(tree, 'b.txt'), 'dos\n');
  r.git(11, '-C', tree, 'add', '-A');
  r.git(11, '-C', tree, 'commit', '-q', '-m', 'x');
  const head = r.git(11, '-C', tree, 'rev-parse', 'HEAD');
  r.git(30, 'merge', '-q', '--ff-only', head);
  // un directorio con el nombre del worktree que no lo es: el git de arriba no contesta por él.
  fs.mkdirSync(path.join(worktreesDir(r.dir, LEGACY_PLATFORM_ID), 'conv-10'));

  const question = (runId: number, repo = REPO): LocalTrunkQuestion => ({ runId, repo, changedAt: 1, start: r.start, head: null, turns: TURNS });
  const batches = [[question(9), question(10)], [question(11, 'acme/otro')]];
  const sent: LocalTrunkAnswer[][] = [];
  const source: LocalTrunkSource = {
    ask: async () => batches.shift() ?? [],
    send: async (answers) => void sent.push(answers),
    checkout: (repo) => (repo === REPO ? r.dir : null),
    alive: () => true,
  };
  const watch = new LocalTrunkWatch(LEGACY_PLATFORM_ID, source, scrubEnv(process.env));
  await watch.round(T0);
  assert.deepEqual(sent.map((b) => b.map((a) => [a.runId, a.result, a.head])), [[[9, 'landed', head], [10, 'missing', undefined]], [[11, 'missing', undefined]]]);
  batches.push([question(9)]);
  await watch.round(T0 + LOCAL_TRUNK_REFRESH_MS - 1);
  assert.equal(sent.length, 2);
  await watch.round(T0 + LOCAL_TRUNK_REFRESH_MS);
  assert.equal(sent.length, 3);
});

test('el cable: 204 y 404 son «nada que mirar», otro error se dice y las respuestas van enteras', async () => {
  const [seen, statuses]: [Array<[string, string, string]>, number[]] = [[], [204, 404, 500, 200, 204, 409]];
  const question: LocalTrunkQuestion = { runId: 1, repo: REPO, changedAt: 1, start: null, head: 'b'.repeat(40), turns: TURNS };
  const server = http.createServer((req, res) => {
    if (req.url!.includes('token')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }));
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      seen.push([req.method!, req.url!, body]);
      const status = statuses.shift()!;
      res.writeHead(status, { 'content-type': 'application/json' }).end(status === 200 ? JSON.stringify({ runs: [question, { runId: 'x' }] }) : undefined);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const platform = createDuckhunt42Platform('duckhunt', { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clientId: 'c', refreshToken: 'r' } as never);
    assert.deepEqual([await platform.localTrunk(), await platform.localTrunk()], [[], []]);
    await assert.rejects(platform.localTrunk(), /500/);
    assert.deepEqual(await platform.localTrunk(), [question]);
    const answers: LocalTrunkAnswer[] = [{ runId: 1, repo: REPO, changedAt: 1, result: 'missing' }];
    await platform.sendLocalTrunk(answers);
    await assert.rejects(platform.sendLocalTrunk(answers), /409/);
    assert.deepEqual(seen.map(([method, url]) => `${method} ${url}`).slice(3), ['GET', 'POST', 'POST'].map((m) => `${m} /api/runner/local-trunk`));
    assert.deepEqual(JSON.parse(seen.at(-1)![2]), { runs: answers });
  } finally {
    server.close();
  }
});

test('el daemon lo anuncia, y solo pregunta tras un claim con respuesta', async (t) => {
  t.mock.method(console, 'log', () => {});
  const dir = fs.mkdtempSync(path.join(root, 'daemon-'));
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(dir, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
  const r = new Repo();
  const head = r.commit(11, { 'b.txt': 'dos\n' });
  fs.writeFileSync(configPath(), JSON.stringify({ baseUrl: 'https://duckhunt.test', clientId: 'c1', refreshToken: 'r1', repos: { [REPO]: { path: r.dir } }, aws: {}, defaults: {} }), { mode: 0o600 });
  const { factories, created } = fakeFactories();
  const d = internals(loadConfig()!, { factories });
  await d.reloadConfig();
  const platform = created.get(LEGACY_PLATFORM_ID)!;
  const batches: LocalTrunkQuestion[][] = [[{ runId: 1, repo: REPO, changedAt: 1, start: r.start, head, turns: TURNS }]];
  const asked: number[] = [];
  const answered = new Promise<LocalTrunkAnswer[]>((resolve) => {
    Object.assign(platform, { localTrunk: async () => { asked.push(1); return batches.shift() ?? []; }, sendLocalTrunk: async (a: LocalTrunkAnswer[]) => resolve(a) });
  });
  platform.claims = [UNAVAILABLE];
  await d.pollOnce(legacyOf(d));
  assert.equal(asked.length, 0);
  await d.pollOnce(legacyOf(d));
  assert.deepEqual((await answered).map((a) => [a.result, a.landing?.commit]), [['landed', head]]);
  assert.ok(platform.announces.at(-1)!.capabilities.includes('local_trunk'));
});

test('un server que falla no tumba nada: se apunta y se vuelve a preguntar en la siguiente vuelta', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  let asked = 0;
  const watch = new LocalTrunkWatch(LEGACY_PLATFORM_ID, { ask: async () => { asked++; throw new Error('sin red'); }, send: async () => {}, checkout: () => null, alive: () => true }, scrubEnv(process.env));
  await watch.round(T0);
  await watch.round(T0 + LOCAL_TRUNK_REFRESH_MS);
  assert.deepEqual([asked, error.mock.callCount()], [2, 2]);
});
