// toolset_v1 en sombra (t#495, M5): el render del daemon contra las listas que el server manda en cada caso de su
// matriz (test/fixtures/toolset-v1, vendorizados del protocolo), la validación estricta del toolset, su corte con el
// techo de la plataforma, que el claim lo guarde en sombra sin tocar claim.toolset y el diff recortado.
// las únicas diferencias admitidas son las buscadas: TOOLSET_SHADOW_KNOWN.awsWithoutGrant, un run de lectura sin grant
// de aws, al que el kit legacy da la aws en lectura con la identidad por defecto de la máquina y toolset_v1 no (decisión
// de t#495: `aws.default` la expone el usuario a mano), y TOOLSET_SHADOW_KNOWN.awsReadAllowlist (0.50.0, R1b), un server
// anterior a la tabla de operaciones, que rinde la aws en lectura por verbos. esos casos tienen que casar EXACTO con las
// listas del server estrechadas como las estrecha el parse del claim (shadow.ts::withAwsAllowlist) y sin esos patrones.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { announcedCapabilities } from '../src/announced-capabilities.js';
import { opencodePolicies } from '../src/backends/acp/opencode-profile.js';
import { parseClaim } from '../src/claim.js';
import { LEGACY_CEILING, DEFAULT_CEILING, type ToolsetCeiling } from '../src/platforms/types.js';
import { intersectToolset } from '../src/toolset/intersect.js';
import { parseToolsetV1 } from '../src/toolset/parse.js';
import { AWS_READ_ALLOWED, pushesFreely, renderClaudeTools, VCS_PUSH_DENY, type ClaudeTools } from '../src/toolset/render.js';
import { compareToolset, withAwsAllowlist } from '../src/toolset/shadow.js';
import {
  RUNNER_CAPABILITY,
  RUNNER_TOOLSET_SHADOW_ID_MAX_CHARS,
  RUNNER_TOOLSET_SHADOW_IDS_MAX,
  TOOLSET_SHADOW_KNOWN,
  VCS_MERGE_DENY,
  type ToolsetV1,
} from '../src/vendor/runner-protocol/index.js';

// los tests compilan a dist-test/test: los fixtures se leen del árbol fuente.
const FIXTURES = new URL('../../test/fixtures/', import.meta.url);

interface V1Fixture {
  capabilities: string[];
  toolset: unknown;
  tools: { allowed: string[]; disallowed: string[] };
  permissionMode: string;
  mcpServerName: string;
}

const readJson = <T>(rel: string): T => JSON.parse(fs.readFileSync(new URL(rel, FIXTURES), 'utf8')) as T;
const V1_FILES = fs
  .readdirSync(new URL('toolset-v1/', FIXTURES))
  .filter((f) => f.endsWith('.json'))
  .sort();
const AWS_READ = new Set(AWS_READ_ALLOWED);

const base: ToolsetV1 = {
  v: 1,
  shell: 'full',
  fsWrite: true,
  memory: true,
  web: true,
  vcsPush: true,
  grants: [
    { type: 'repo', key: 'acme/api', access: 'full' },
    { type: 'aws', key: '123456789012' },
  ],
  platformTools: ['duckhunt-entry-get', 'duckhunt-note-add'],
};

test('render: cada caso de la matriz del server da sus listas; la única diferencia, la buscada y solo ella', (t) => {
  assert.equal(V1_FILES.length, fs.readdirSync(new URL('claim-kits/', FIXTURES)).length, 'un toolset_v1 por claim de la matriz');
  const outcome = V1_FILES.map((file) => {
    const fx = readJson<V1Fixture>(`toolset-v1/${file}`);
    const toolset = parseToolsetV1(fx.toolset);
    const ctx = { mcpServerName: fx.mcpServerName, awsCli: fx.capabilities.includes(RUNNER_CAPABILITY.aws) };
    const server: ClaudeTools = { ...fx.tools, permissionMode: fx.permissionMode };
    const rendered = renderClaudeTools(toolset, ctx);
    const shadow = compareToolset(server, toolset, ctx);
    assert.equal(shadow.explained, true, `${file}: ${JSON.stringify(shadow.diff)}`);
    if (shadow.match) {
      // orden incluido: el render repite el del server.
      assert.deepEqual(rendered, server, file);
      return 'match';
    }
    // lo buscado (ver cabecera), y lo dice explained: el server no lo avisa. el allow, orden incluido; el deny, como
    // conjunto (el del protocolo va al final de las listas estrechadas).
    const withoutGrant = shadow.known.includes(TOOLSET_SHADOW_KNOWN.awsWithoutGrant);
    const normalized = withAwsAllowlist(server, toolset);
    assert.deepEqual(shadow.known, [...(withoutGrant ? [TOOLSET_SHADOW_KNOWN.awsWithoutGrant] : []), TOOLSET_SHADOW_KNOWN.awsReadAllowlist], file);
    assert.deepEqual(rendered.allowed, normalized.allowed.filter((id) => !withoutGrant || !AWS_READ.has(id)), file);
    assert.deepEqual([...rendered.disallowed].sort(), [...normalized.disallowed].sort(), file);
    return withoutGrant ? 'awsWithoutGrant' : 'awsReadAllowlist';
  });
  const count = (kind: string): number => outcome.filter((o) => o === kind).length;
  t.diagnostic(
    `${count('match')} sin diferencia, ${count('awsReadAllowlist')} con la aws por verbos del server, ${count('awsWithoutGrant')} además sin grant de aws, de ${V1_FILES.length}`,
  );
  assert.ok(count('match') > 0);
});

// el flip (t#495, M5): ante una máquina que anuncia su aws por defecto, el server concede `default` a los runs sin
// cuenta, así que la diferencia buscada solo queda en los que traen una cuenta que la máquina no anuncia (aws_strict).
test('render ante una máquina que anuncia su aws por defecto: las listas del server sin diferencia, salvo una cuenta no anunciada', (t) => {
  const files = fs
    .readdirSync(new URL('toolset-v1-aws-default/', FIXTURES))
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.ok(files.length > 0 && files.every((f) => V1_FILES.includes(f)), 'un caso de la matriz cada uno');
  const outcome = files.map((file) => {
    const fx = readJson<V1Fixture>(`toolset-v1-aws-default/${file}`);
    const toolset = parseToolsetV1(fx.toolset);
    const ctx = { mcpServerName: fx.mcpServerName, awsCli: fx.capabilities.includes(RUNNER_CAPABILITY.aws) };
    const server: ClaudeTools = { ...fx.tools, permissionMode: fx.permissionMode };
    const shadow = compareToolset(server, toolset, ctx);
    assert.equal(shadow.explained, true, `${file}: ${JSON.stringify(shadow.diff)}`);
    if (shadow.match) {
      assert.deepEqual(renderClaudeTools(toolset, ctx), server, file);
      return 'match';
    }
    // la aws por verbos de un server anterior a la tabla (0.50.0) y la cuenta del run que no anuncia la máquina, ni cae
    // en `default`.
    const withoutGrant = shadow.known.includes(TOOLSET_SHADOW_KNOWN.awsWithoutGrant);
    assert.ok(!withoutGrant || !toolset.grants.some((g) => g.type === 'aws'), `${file}: con grant de aws no debería quedar diferencia`);
    assert.deepEqual(shadow.known, [...(withoutGrant ? [TOOLSET_SHADOW_KNOWN.awsWithoutGrant] : []), TOOLSET_SHADOW_KNOWN.awsReadAllowlist], file);
    return withoutGrant ? 'awsWithoutGrant' : 'awsReadAllowlist';
  });
  const count = (kind: string): number => outcome.filter((o) => o === kind).length;
  t.diagnostic(`${count('match')} sin diferencia, ${count('awsWithoutGrant')} con una cuenta no anunciada, de ${files.length}`);
  assert.ok(count('awsWithoutGrant') < outcome.length / 2, 'casi todos casan: la aws por defecto cubre lo que daba el kit legacy');
});

test('parse: un toolset válido pasa tal cual; lo que no casa con el cable se rechaza entero', () => {
  assert.deepEqual(parseToolsetV1(base), base);
  const bad: [string, unknown][] = [
    ['no objeto', 'x'],
    ['campo desconocido', { ...base, extra: true }],
    ['otra versión', { ...base, v: 2 }],
    ['shell fuera de catálogo', { ...base, shell: 'root' }],
    ['flag que falta', { ...base, web: undefined }],
    ['flag no booleano', { ...base, vcsPush: 'sí' }],
    ['grants no lista', { ...base, grants: {} }],
    ['grant con campo desconocido', { ...base, grants: [{ type: 'repo', key: 'a/b', path: '/etc' }] }],
    ['tipo de grant no válido', { ...base, grants: [{ type: 'Repo', key: 'a/b' }] }],
    ['clave con espacios', { ...base, grants: [{ type: 'repo', key: 'a b' }] }],
    ['acceso fuera de catálogo', { ...base, grants: [{ type: 'repo', key: 'a/b', access: 'root' }] }],
    ['grants repetidos', { ...base, grants: [{ type: 'repo', key: 'a/b' }, { type: 'repo', key: 'a/b', access: 'full' }] }],
    ['demasiados grants', { ...base, grants: Array.from({ length: 33 }, (_, i) => ({ type: 'repo', key: `a/${i}` })) }],
    ['tool con coma', { ...base, platformTools: ['a,b'] }],
    ['tool no texto', { ...base, platformTools: [1] }],
  ];
  bad.forEach(([what, raw]) => assert.throws(() => parseToolsetV1(raw), /toolset_v1 inválido/, what));
});

test('techo: mínimo por nivel y AND por flag; un grant de un tipo sin techo se cae; lo recortado se anota', () => {
  assert.deepEqual(intersectToolset(base, LEGACY_CEILING), {
    toolset: { ...base, grants: [base.grants[0]!, { ...base.grants[1]!, access: 'read' }] },
    narrowed: [],
  });
  assert.deepEqual(intersectToolset(base, DEFAULT_CEILING), {
    toolset: { ...base, shell: 'none', fsWrite: false, memory: false, web: false, vcsPush: false, grants: [] },
    narrowed: ['shell', 'fsWrite', 'memory', 'web', 'vcsPush', 'grant:repo:acme/api', 'grant:aws:123456789012'],
  });
  const ceiling: ToolsetCeiling = { ...LEGACY_CEILING, shell: 'read', vcsPush: false, access: { repo: 'read' }, platformTools: ['duckhunt-entry-get'] };
  assert.deepEqual(intersectToolset(base, ceiling), {
    toolset: { ...base, shell: 'read', vcsPush: false, grants: [{ type: 'repo', key: 'acme/api', access: 'read' }], platformTools: ['duckhunt-entry-get'] },
    narrowed: ['shell', 'vcsPush', 'grant:repo:acme/api', 'grant:aws:123456789012', 'platformTools'],
  });
  // pedir menos que el techo no es recortar.
  assert.deepEqual(intersectToolset({ ...base, shell: 'none', web: false }, LEGACY_CEILING).narrowed, []);
});

test('claim: el toolset va en sombra con las listas del server tal cual; claim.toolset sigue null', (t) => {
  const kit = readJson<Record<string, unknown>>('claim-kits/prompt-read-full.json');
  const v1 = readJson<V1Fixture>('toolset-v1/prompt-read-full.json');
  const claim = parseClaim({ ...kit, toolset: v1.toolset });
  assert.equal(claim.toolset, null, 'en sombra: nada aísla ni cambia el spawn');
  assert.deepEqual(claim.toolsetShadow?.toolset, parseToolsetV1(v1.toolset));
  assert.deepEqual(claim.toolsetShadow?.server, { ...v1.tools, permissionMode: v1.permissionMode }, 'las del server, antes del deny forzado de lectura');
  assert.ok(claim.tools.disallowed.length > v1.tools.disallowed.length, 'el spawn sí lleva el deny forzado');
  assert.equal(parseClaim(kit).toolsetShadow, null, 'sin toolset, sin sombra');
  const warn = t.mock.method(console, 'warn', () => {});
  const broken = parseClaim({ ...kit, toolset: { ...(v1.toolset as object), extra: 1 } });
  assert.equal(broken.toolsetShadow, null, 'uno mal formado no tumba el claim');
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /toolset_v1 inválido: el toolset con campos desconocidos \(extra\): sin sombra/);
});

test('sombra: el diff se recorta a los topes del server; el permission mode del daemon, si difiere', () => {
  const toolset = { ...base, shell: 'none' as const, grants: [] };
  const ctx = { mcpServerName: 'duckhunt', awsCli: true };
  const many = Array.from({ length: RUNNER_TOOLSET_SHADOW_IDS_MAX + 5 }, (_, i) => `mcp__duckhunt__tool-${i}-${'x'.repeat(RUNNER_TOOLSET_SHADOW_ID_MAX_CHARS)}`);
  const server: ClaudeTools = { ...renderClaudeTools(toolset, ctx), permissionMode: 'default' };
  const shadow = compareToolset({ ...server, allowed: [...server.allowed, ...many] }, toolset, ctx);
  assert.equal(shadow.match, false);
  assert.equal(shadow.explained, false);
  assert.deepEqual(shadow.known, []);
  assert.equal(shadow.diff?.allowedMissing.length, RUNNER_TOOLSET_SHADOW_IDS_MAX);
  assert.ok(shadow.diff?.allowedMissing.every((id) => id.length <= RUNNER_TOOLSET_SHADOW_ID_MAX_CHARS));
  assert.equal(shadow.diff?.permissionMode, 'dontAsk');
  assert.deepEqual(compareToolset({ ...server, permissionMode: 'dontAsk' }, toolset, ctx), { match: true, explained: true, known: [], diff: null });
});

test('subagentes (t#636): Agent, Task y TaskStop tras la plataforma; Workflow solo si se concede; las otras sesiones, negadas', () => {
  const ctx = { mcpServerName: 'duckhunt', awsCli: true };
  const plain = renderClaudeTools(base, ctx);
  assert.ok(!plain.allowed.includes('Agent') && !plain.disallowed.includes('ListAgents'), 'sin las claves, el render de siempre');
  const sub = renderClaudeTools({ ...base, subagents: true, workflows: false }, ctx);
  assert.deepEqual(sub.allowed.slice(-3), ['Agent', 'Task', 'TaskStop']);
  assert.deepEqual(sub.disallowed.slice(-3), ['ListAgents', 'SendMessage', 'Workflow']);
  const wf = renderClaudeTools({ ...base, subagents: true, workflows: true, autonomy: 'manual', approvals: [] }, ctx);
  assert.deepEqual(wf.allowed.filter((t) => ['Agent', 'Task', 'TaskStop', 'Workflow'].includes(t)), ['Agent', 'Task', 'TaskStop', 'Workflow'], 'en cualquier nivel');
  assert.ok(!wf.disallowed.includes('Workflow'));
  assert.throws(() => parseToolsetV1({ ...base, workflows: true }), /workflows sin subagents/);
  assert.throws(() => parseToolsetV1({ ...base, subagents: 'sí' }), /subagents no booleano/);
  assert.deepEqual(parseToolsetV1({ ...base, subagents: true, workflows: false }).subagents, true);
});


test('fsRead false (t#701): sin Read, Grep ni Glob en el allow y negadas; ausente, el render de siempre; el techo no lo reabre', () => {
  const ctx = { mcpServerName: 'duckhunt', awsCli: false };
  const READS = ['Read', 'Grep', 'Glob'];
  const plain = renderClaudeTools(base, ctx);
  assert.ok(READS.every((tool) => plain.allowed.includes(tool) && !plain.disallowed.includes(tool)), 'sin la clave, leer es la base de todo run');
  // un run que es solo cliente del mcp de la plataforma: ni shell, ni escritura, ni web, ni leer ficheros.
  const client: ToolsetV1 = { ...base, shell: 'none', fsWrite: false, memory: false, web: false, grants: [], platformTools: ['duckhunt-brief'], fsRead: false };
  const off = renderClaudeTools(client, ctx);
  assert.deepEqual(off.allowed, ['mcp__duckhunt__duckhunt-brief']);
  assert.ok(READS.every((tool) => off.disallowed.includes(tool)));
  assert.equal(parseToolsetV1(client).fsRead, false);
  assert.equal('fsRead' in parseToolsetV1(base), false);
  assert.throws(() => parseToolsetV1({ ...base, fsRead: true }), /fsRead solo admite false/);
  assert.equal(intersectToolset(client, LEGACY_CEILING).toolset.fsRead, false);
  // una regla recordada de leer no las reabre: se descarta y se anota, como las de una shell que no se concede.
  const remembered = renderClaudeTools({ ...client, autonomy: 'auto', approvals: ['Read', 'Grep(src/**)', 'mcp__duckhunt__duckhunt-brief'] }, ctx);
  assert.deepEqual(remembered.allowed, ['mcp__duckhunt__duckhunt-brief']);
  assert.ok(announcedCapabilities({ hasAws: false, supported: new Set() }).includes(RUNNER_CAPABILITY.toolsetFsRead));
});

test('monitor (t#743): Monitor tras Workflow donde Bash va al allow; con la clave, programaciones y lo que sale de la máquina al deny', () => {
  const ctx = { mcpServerName: 'duckhunt', awsCli: true };
  const DENIED = ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'RemoteTrigger'];
  const plain = renderClaudeTools(base, ctx);
  assert.ok(!plain.allowed.includes('Monitor') && !plain.disallowed.some((t) => t === 'Monitor' || DENIED.includes(t)), 'sin la clave, el render de siempre');
  const on = renderClaudeTools({ ...base, subagents: true, workflows: true, monitor: true }, ctx);
  assert.deepEqual(on.allowed.slice(-2), ['Workflow', 'Monitor']);
  assert.deepEqual(on.disallowed.slice(-DENIED.length), DENIED);
  // en auto Bash no va al allow (lo decide el clasificador): Monitor tampoco, y no se niega.
  const auto = renderClaudeTools({ ...base, monitor: true, autonomy: 'auto', approvals: [] }, ctx);
  assert.ok(!auto.allowed.includes('Monitor') && !auto.disallowed.includes('Monitor'));
  assert.ok(renderClaudeTools({ ...base, monitor: true, autonomy: 'bypass', approvals: [] }, ctx).allowed.includes('Monitor'), 'en bypass, como Bash');
  const off = renderClaudeTools({ ...base, shell: 'read', monitor: false }, ctx);
  assert.deepEqual(off.disallowed.slice(-(DENIED.length + 1)), ['Monitor', ...DENIED]);
  assert.throws(() => parseToolsetV1({ ...base, shell: 'read', monitor: true }), /monitor sin shell full/);
  assert.throws(() => parseToolsetV1({ ...base, monitor: 'sí' }), /monitor no booleano/);
  assert.equal(parseToolsetV1({ ...base, monitor: false }).monitor, false);
  assert.equal('monitor' in parseToolsetV1(base), false);
});

test('vcsMerge false (t#972): empuja su rama y no fusiona; sin push manda el deny de push; otro backend lo trata como sin push', () => {
  const ctx = { mcpServerName: 'duckhunt', awsCli: false };
  const deny = (t: ToolsetV1): string[] => renderClaudeTools(parseToolsetV1(t), ctx).disallowed;
  const free = deny(base);
  assert.deepEqual(deny({ ...base, vcsMerge: false }), [...free, ...VCS_MERGE_DENY]);
  assert.deepEqual(deny({ ...base, vcsPush: false, vcsMerge: false }), [...free, ...VCS_PUSH_DENY], 'el de push ya lo cubre');
  assert.throws(() => parseToolsetV1({ ...base, vcsMerge: true }), /vcsMerge solo admite false/);
  assert.deepEqual([base, { ...base, vcsMerge: false as const }, { ...base, vcsPush: false }].map(pushesFreely), [true, false, false]);
  assert.equal(intersectToolset({ ...base, vcsMerge: false }, LEGACY_CEILING).toolset.vcsMerge, false, 'el techo no lo pierde');
  assert.ok(opencodePolicies({ ...base, vcsMerge: false }, 'x').some((r) => r.resource === 'shell:git push *'));
});
