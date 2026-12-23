// el clic de duckhunt de punta a punta en el daemon (t#972): el comando entra por la cola de la plataforma, queda en la config,
// el daemon prueba los tests del repo una vez, y cada paso sale en el anuncio. con apagarlo desaparece, y una máquina que no
// admite cambios desde duckhunt lo rechaza sin tocar nada.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { StoredConfig } from '../src/config.js';
import { LEGACY_PLATFORM_ID } from '../src/paths.js';
import type { RepoCommand, RepoCommandResult } from '../src/repo-commands.js';
import { scrubEnv } from '../src/scrub-env.js';
import type { RepoProofAnnounce } from '../src/vendor/runner-protocol/index.js';
import { internals } from './daemon-harness.js';
import { FakePlatform } from './fake-platform.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-daemon-proof-'));
const configFile = path.join(root, 'config.json');
const original = { ...process.env };
// el `node --test` del repo de prueba no debe creerse un hijo de este. dentro de before: node ya leyó la suya.
before(() => {
  delete process.env.NODE_TEST_CONTEXT;
});
process.env.DUCKHUNT_RUNNER_HOME = path.join(root, 'home');
process.env.DUCKHUNT_RUNNER_CONFIG = configFile;
after(() => {
  process.env = original;
  fs.rmSync(root, { recursive: true, force: true });
});

const REPO = 'acme/tax';
const CREDENTIAL = { baseUrl: 'https://duckhunt.test', clientId: 'c', refreshToken: 'r' };
const WAIT_MS = 30_000;

function repoDir(): string {
  const dir = fs.mkdtempSync(path.join(root, 'repo-'));
  const env = { ...scrubEnv(process.env), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args: string[]): Buffer => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, env });
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(dir, 'test/a.test.js'), "require('node:test').test('a', () => {});\n");
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
  return dir;
}

class Wire extends FakePlatform {
  queue: RepoCommand[] = [];
  acks: RepoCommandResult[] = [];
  override async commands(): Promise<RepoCommand[]> {
    return this.queue.splice(0);
  }
  override async ackCommands(results: RepoCommandResult[]): Promise<void> {
    this.acks.push(...results);
  }
}

function daemonWith(defaults: StoredConfig['defaults']) {
  const cfg: StoredConfig = { ...CREDENTIAL, repos: { [REPO]: { path: repoDir() } }, aws: {}, defaults };
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const d = internals(cfg);
  const view = d as unknown as { repoProofs: RepoProofAnnounce[]; refreshRepoHealth(force: boolean): Promise<void>; syncRepoCommands(sup: object): Promise<void> };
  const wire = new Wire(LEGACY_PLATFORM_ID, CREDENTIAL);
  const send = async (cmd: Omit<RepoCommand, 'id' | 'repo'>): Promise<RepoCommandResult> => {
    wire.queue.push({ id: wire.acks.length + 1, repo: REPO, ...cmd });
    await view.syncRepoCommands({ id: LEGACY_PLATFORM_ID, platform: wire, wake: () => undefined });
    return wire.acks.at(-1)!;
  };
  return { announced: () => view.repoProofs[0]!, refresh: () => view.refreshRepoHealth(true), send };
}
const saved = (): { on?: boolean; checked?: { tests?: number } } | undefined => (JSON.parse(fs.readFileSync(configFile, 'utf8')) as StoredConfig).repos[REPO]!.prove;

test('encender desde duckhunt: se guarda, se prueba una vez y sale lista; apagar la quita', async () => {
  const d = daemonWith({});
  await d.refresh();
  assert.deepEqual([d.announced().state, d.announced().tools], ['off', ['node --test']]);
  assert.equal((await d.send({ action: 'prove_on', candidateId: d.announced().id! })).ok, true);
  assert.deepEqual([d.announced().state, saved()?.on], ['checking', true]);
  const until = Date.now() + WAIT_MS;
  while (d.announced().state === 'checking' && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([d.announced().state, d.announced().tests, saved()?.checked?.tests], ['ready', 1, 1]);
  assert.equal((await d.send({ action: 'prove_off', candidateId: null })).ok, true);
  assert.deepEqual([d.announced().state, saved()?.on], ['off', undefined]);
});

test('con los cambios remotos apagados se rechaza y la config no cambia', async () => {
  const d = daemonWith({ remoteRepoEdits: false });
  await d.refresh();
  const ack = await d.send({ action: 'prove_on', candidateId: d.announced().id! });
  assert.deepEqual([ack.ok, saved(), d.announced().state], [false, undefined, 'off']);
});
