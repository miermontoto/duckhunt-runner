// el seam de drivers (t#440 P1) con un driver falso: el daemon solo habla con el cli por AgentDriver (anuncia lo que el
// driver dice, prepara, lanza y retira en ese orden, y una preparación rota cierra el segmento sin lanzar), y lo que
// el driver informa sale recortado y enmascarado por la plataforma, sea cual sea el driver. y el registro de drivers.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentDriver, HostFacts, PreparedSegment, SegmentIo, SegmentOutcome, SegmentSpec } from '../src/backends/agent-driver.js';
import { ClaudeDriver } from '../src/backends/claude/claude-driver.js';
import { DriverRegistry } from '../src/backends/driver-registry.js';
import { parseClaim, type ClaimResponse } from '../src/claim.js';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import { RunLease } from '../src/run-lease.js';
import { BACKEND_ATTESTATION, ATTESTATION_EVIDENCE, RUN_BACKEND_UNAVAILABLE_ERROR, RUNNER_BACKEND, RUNNER_CAPABILITY, type BackendAnnounce, type BackendAttestationClaim } from '../src/vendor/runner-protocol/index.js';
import { internals, legacyOf, type DaemonInternals } from './daemon-harness.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url);
const HOST = 'agent-driver.test';
const RUN_ID = 701;
// más que el tope del result del status en el server (20k) y que el de la sesión (128).
const HUGE_CHARS = 30_000;
const RESULT_MAX_CHARS = 20_000;
const SESSION_MAX_CHARS = 128;
const SECRET = `${'gh'}p_${'a'.repeat(36)}`;
const FAKE_CAPABILITIES = ['events', 'prompt'];
const FAKE_ID = 'fake_agent';
const CODEX_ATTESTATIONS: readonly BackendAttestationClaim[] = [{ id: BACKEND_ATTESTATION.closedPolicy, by: ATTESTATION_EVIDENCE.conformance }];

class FakeDriver implements AgentDriver {
  readonly command = 'fake-agent';
  version: string | null = '1.0.0';
  readonly calls: string[] = [];
  facts: HostFacts | null = null;
  on = true;
  catalog: string[] = [];

  constructor(
    private readonly broken = false,
    readonly id: string = FAKE_ID,
  ) {}

  enabled(): boolean {
    return this.on;
  }

  attestations(): readonly BackendAttestationClaim[] {
    return this.id === RUNNER_BACKEND.codex ? CODEX_ATTESTATIONS : [];
  }

  models(): readonly string[] {
    return this.catalog;
  }

  async detect(): Promise<void> {
    this.calls.push('detect');
  }

  start(): void {
    this.calls.push('start');
  }

  capabilities(facts: HostFacts): string[] {
    this.facts = facts;
    return FAKE_CAPABILITIES;
  }

  prepare(spec: SegmentSpec): PreparedSegment {
    this.calls.push(`prepare ${spec.claim.run.id} ${spec.platform.id}`);
    if (this.broken) throw new Error('no se pudo preparar el segmento');
    return { dispose: () => this.calls.push('dispose') };
  }

  async run(spec: SegmentSpec, _prepared: PreparedSegment, io: SegmentIo): Promise<SegmentOutcome> {
    this.calls.push('run');
    io.note('el agente falso trabaja');
    return {
      report: { status: 'done', result: `${SECRET} ${'x'.repeat(HUGE_CHARS)}`, toolCalls: 3, sessionId: 's'.repeat(HUGE_CHARS) },
      facts: { killedBy: null, exitCode: 0, isError: false, subtype: null },
      toolsByName: { Read: 3 },
      commands: () => {
        this.calls.push('commands');
        return null;
      },
    };
  }
}

const savedEnv = { ...process.env };
let root = '';
const statuses: Record<string, unknown>[] = [];
const events: { body?: string }[] = [];
const realFetch = globalThis.fetch;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-driver-'));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/oauth/token')) return Response.json({ access_token: 'a', refresh_token: 'r2', expires_in: 3600 });
    if (url.pathname.endsWith('/heartbeat')) return Response.json({ status: 'running', cancel: false });
    if (url.pathname.endsWith('/status')) statuses.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (url.pathname.endsWith('/events')) events.push(...((JSON.parse(String(init?.body)) as { events: { body?: string }[] }).events ?? []));
    return Response.json({ ok: true });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  Object.keys(process.env).forEach((k) => delete process.env[k]);
  Object.assign(process.env, savedEnv);
  fs.rmSync(root, { recursive: true, force: true });
});

type DriverDaemon = DaemonInternals & { capabilities(): string[]; announce(s: unknown): { claudeVersion: string | null; backends: BackendAnnounce[] | null } };

const readFixture = (rel: string): Record<string, unknown> => JSON.parse(fs.readFileSync(new URL(rel, FIXTURES), 'utf8')) as Record<string, unknown>;
// un claim de un fixture sin repo ni sesión (el daemon de la prueba no tiene repos mapeados).
const bareClaim = (raw: Record<string, unknown>): ClaimResponse => {
  const run = { ...(raw.run as Record<string, unknown>), id: RUN_ID, repo: null, branch: null, isolation: undefined, sessionId: null };
  return parseClaim({ ...raw, run } as unknown, { canBypass: true });
};

async function daemonWith(driver: AgentDriver | AgentDriver[], name: string): Promise<{ d: DriverDaemon; claim: ClaimResponse }> {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const config: RunnerConfig = { baseUrl: `https://${HOST}`, clientId: 'c1', refreshToken: 'r1', label: 'fa', repos: {}, aws: {}, defaults: {} };
  fs.writeFileSync(path.join(dir, 'runner.json'), JSON.stringify(config), { mode: 0o600 });
  process.env.DUCKHUNT_RUNNER_CONFIG = path.join(dir, 'runner.json');
  process.env.DUCKHUNT_RUNNER_HOME = path.join(dir, 'home');
  const d = internals(loadConfig()!, { drivers: Array.isArray(driver) ? driver : [driver] }) as DriverDaemon;
  await d.reloadConfig();
  return { d, claim: bareClaim(readFixture('claim-kits/prompt-read-full.json')) };
}

test('el daemon anuncia lo que dice su driver y lanza por la interfaz: preparar, lanzar, retirar; el informe sale recortado', async (t) => {
  t.mock.method(console, 'log', () => {});
  statuses.length = 0;
  events.length = 0;
  const driver = new FakeDriver();
  const { d, claim } = await daemonWith(driver, 'ok');
  assert.deepEqual(d.capabilities(), FAKE_CAPABILITIES);
  assert.equal(typeof driver.facts?.hasAws, 'boolean', 'le pasa lo que sabe de la máquina');
  assert.equal(d.announce(legacyOf(d)).claudeVersion, null, 'sin driver de claude, el cable no inventa su versión');
  assert.equal(d.announce(legacyOf(d)).backends, null, 'un solo driver: sin backends');
  await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  assert.deepEqual(driver.calls, [`prepare ${RUN_ID} duckhunt`, 'run', 'dispose', 'commands']);
  const [status, ...more] = statuses;
  assert.equal(more.length, 0);
  assert.equal(status!.status, 'done');
  assert.equal((status!.result as string).length, RESULT_MAX_CHARS, 'el result, al tope del server');
  assert.equal((status!.result as string).includes(SECRET), false, 'y enmascarado');
  assert.equal((status!.sessionId as string).length, SESSION_MAX_CHARS);
  assert.ok(events.some((e) => e.body === 'el agente falso trabaja'), 'las notas del driver van al feed');
});

test('una preparación rota cierra el segmento como failed sin lanzar ni retirar nada', async (t) => {
  t.mock.method(console, 'log', () => {});
  statuses.length = 0;
  const driver = new FakeDriver(true);
  const { d, claim } = await daemonWith(driver, 'broken');
  await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  assert.deepEqual(driver.calls, [`prepare ${RUN_ID} duckhunt`]);
  assert.deepEqual([statuses[0]?.status, statuses[0]?.error], ['failed', 'no se pudo preparar el segmento']);
});

test('registro de drivers: el primero es el principal, un backend sin driver lanza y no se repiten', () => {
  const a = new FakeDriver();
  const registry = new DriverRegistry([a]);
  assert.equal(registry.primary, a);
  assert.equal(registry.get('fake_agent'), a);
  assert.equal(registry.find('fake_agent'), a);
  assert.equal(registry.find('claude_code'), null, 'find nunca lanza');
  assert.equal(registry.versionOf('fake_agent'), '1.0.0');
  assert.equal(registry.versionOf('claude_code'), null);
  assert.throws(() => registry.get('claude_code'), /no tiene driver para el backend claude_code/);
  assert.throws(() => new DriverRegistry([]), /al menos un driver/);
  assert.throws(() => new DriverRegistry([a, new FakeDriver()]), /repetido: fake_agent/);
});

test('backends: con otro driver activo se anuncian (capability al final y la lista); apagado o sin él, el cable de siempre', async () => {
  const codex = new FakeDriver(false, RUNNER_BACKEND.codex);
  codex.version = '0.9.0';
  const { d } = await daemonWith([new ClaudeDriver(), codex], 'announce');
  const caps = d.capabilities();
  assert.equal(caps.at(-1), RUNNER_CAPABILITY.backends);
  const backends = d.announce(legacyOf(d)).backends;
  assert.deepEqual(
    backends?.map((b) => b.id),
    [RUNNER_BACKEND.claudeCode, RUNNER_BACKEND.codex],
  );
  assert.deepEqual(backends?.[1], { id: RUNNER_BACKEND.codex, version: '0.9.0', capabilities: [RUNNER_CAPABILITY.prompt], attestations: CODEX_ATTESTATIONS }, 'solo sus capabilities de backend');
  assert.ok(backends?.[0]?.capabilities.every((c) => caps.includes(c)), 'las de claude, las planas de su driver');
  codex.catalog = ['gpt-6.3-astra', 'gpt-6-luna'];
  assert.deepEqual(d.announce(legacyOf(d)).backends?.[1]?.models, ['gpt-6.3-astra', 'gpt-6-luna'], 'con catálogo, sus modelos (P12)');
  assert.equal(d.announce(legacyOf(d)).backends?.[0]?.models, undefined, 'sin catálogo, sin la clave');
  codex.on = false;
  assert.equal(d.capabilities().includes(RUNNER_CAPABILITY.backends), false);
  assert.deepEqual(d.capabilities(), caps.slice(0, -1), 'apagado: exactamente las de antes');
  assert.equal(d.announce(legacyOf(d)).backends, null);
});

test('run.backend: los claim-kits no lo traen (van al principal), los de claim-kits-backends sí; sin forma de id invalida el claim', () => {
  const kits = fs.readdirSync(new URL('claim-kits/', FIXTURES)).filter((f) => f.endsWith('.json'));
  assert.ok(kits.length > 0);
  kits.forEach((f) => assert.equal(parseClaim(readFixture(`claim-kits/${f}`), { canBypass: true }).run.backend, null, f));
  const backends = fs.readdirSync(new URL('claim-kits-backends/', FIXTURES)).filter((f) => f.endsWith('.json'));
  assert.ok(backends.length > 0);
  backends.forEach((f) => assert.equal(parseClaim(readFixture(`claim-kits-backends/${f}`), { canBypass: true }).run.backend, RUNNER_BACKEND.codex, f));
  const raw = readFixture('claim-kits-backends/prompt-read-codex.json');
  ['Codex', 'co dex', 7, 'a'.repeat(41)].forEach((backend) =>
    assert.throws(() => parseClaim({ ...raw, run: { ...(raw.run as Record<string, unknown>), backend } }, { canBypass: true }), /run\.backend/),
  );
  assert.equal(parseClaim({ ...raw, run: { ...(raw.run as Record<string, unknown>), backend: null } }, { canBypass: true }).run.backend, null);
});

test('el claim de un backend con driver va a ese driver; uno de claim-kits, al principal', async (t) => {
  t.mock.method(console, 'log', () => {});
  statuses.length = 0;
  const primary = new FakeDriver();
  const codex = new FakeDriver(false, RUNNER_BACKEND.codex);
  const { d, claim } = await daemonWith([primary, codex], 'route');
  await d.executeRun(legacyOf(d), bareClaim(readFixture('claim-kits-backends/prompt-read-codex.json')), new RunLease(String(RUN_ID)));
  assert.deepEqual(codex.calls, [`prepare ${RUN_ID} duckhunt`, 'run', 'dispose', 'commands']);
  assert.deepEqual(primary.calls, []);
  await d.executeRun(legacyOf(d), claim, new RunLease(claim.run.id));
  assert.deepEqual(primary.calls, [`prepare ${RUN_ID} duckhunt`, 'run', 'dispose', 'commands']);
  assert.deepEqual(statuses.map((s) => s.status), ['done', 'done']);
});

test('un backend que la máquina no tiene, o tiene apagado, cierra el segmento con backend_unavailable sin lanzar nada', async (t) => {
  t.mock.method(console, 'log', () => {});
  const primary = new FakeDriver();
  const codex = new FakeDriver(false, RUNNER_BACKEND.codex);
  codex.on = false;
  const cases: [string, AgentDriver[]][] = [
    ['missing', [primary]],
    ['disabled', [primary, codex]],
  ];
  for (const [name, drivers] of cases) {
    statuses.length = 0;
    const { d } = await daemonWith(drivers, `unavailable-${name}`);
    await d.executeRun(legacyOf(d), bareClaim(readFixture('claim-kits-backends/prompt-edit-codex.json')), new RunLease(String(RUN_ID)));
    assert.equal(statuses.length, 1, name);
    assert.deepEqual([statuses[0]?.status, statuses[0]?.error, statuses[0]?.segment], ['failed', RUN_BACKEND_UNAVAILABLE_ERROR, 1], name);
  }
  assert.deepEqual(primary.calls, [], 'nunca cae en el principal');
  assert.deepEqual(codex.calls, [], 'ni lanza el apagado');
});
