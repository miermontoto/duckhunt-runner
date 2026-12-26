// lo que codex y opencode ganan en t#893: la cuota en tokens de un backend sin coste en usd, sus slash commands, la aws del
// run en el env (nunca ~/.aws) y las tools de los recursos del run servidas por el daemon.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { AuditLog, claimedRecord, closedRecord, quotaExhausted } from '../src/audit.js';
import { opencodeOwnCommands, opencodeSlashOf } from '../src/backends/acp/opencode-commands.js';
import { opencodeGaps } from '../src/backends/acp/opencode-profile.js';
import type { AgentDriver, HostFacts } from '../src/backends/agent-driver.js';
import { awsSegmentEnv, wantsAws } from '../src/backends/aws-credentials.js';
import { boundedSlash, slashCommand } from '../src/backends/backend-slash.js';
import { codexFeedEvents } from '../src/backends/codex/codex-feed.js';
import { codexGaps } from '../src/backends/codex/codex-render.js';
import { codexSlashOf } from '../src/backends/codex/codex-skills.js';
import { localToolHandler } from '../src/backends/codex/codex-tools.js';
import { DriverRegistry, UNBUDGETED } from '../src/backends/driver-registry.js';
import { quotaTokens } from '../src/backends/token-usage.js';
import { parseClaim } from '../src/claim.js';
import type { FeedContext } from '../src/feed.js';
import { LocalMcpTools } from '../src/local-mcp-tools.js';
import type { RunMcp } from '../src/resources/lifecycle.js';
import { SlashCommandCatalog } from '../src/slash-commands.js';
import { TOOLSET_V1, type ToolsetV1 } from '../src/vendor/runner-protocol/index.js';

const FACTS: HostFacts = { hasAws: true, bypassPermissions: true, remoteRepoEdits: undefined, toolsetRender: undefined, browser: true };
const toolset = (t: Partial<ToolsetV1> = {}): ToolsetV1 => ({ v: TOOLSET_V1, shell: 'full', fsWrite: true, memory: false, web: false, vcsPush: true, grants: [], platformTools: [], ...t });
const AWS_GRANT = { type: 'aws', key: '123456789012', access: 'full' } as const;
const SECRET = 'SECRET_MARKER';
const realPath = process.env.PATH;
let tmp = '';

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-features-'));
  process.env.DUCKHUNT_RUNNER_HOME = path.join(tmp, 'home');
});
afterEach(() => {
  process.env.PATH = realPath;
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// --- cuota en tokens ---

test('cuota: cuenta los tokens nuevos de los cierres del día y agota la plataforma', () => {
  assert.equal(quotaTokens({ inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50 }), 150);
  assert.equal(quotaTokens({ inputTokens: 10, outputTokens: 5 }), 15);
  const now = Date.now();
  const s = { platform: 'beta', protocol: 'duckhunt-42', at: now };
  const claim = parseClaim(JSON.parse(fs.readFileSync(new URL('../../test/fixtures/claim-kits/prompt-edit-full.json', import.meta.url), 'utf8')) as unknown);
  const log = new AuditLog(() => now);
  log.append(claimedRecord(s, claim, { grants: [], toolset: null, attestations: [] }));
  const closed = closedRecord(s, claim, { startedAt: now, lockWaitMs: 0, materialized: [], report: { status: 'done', tokens: { inputTokens: 1000, cachedInputTokens: 900, outputTokens: 50 } }, toolsByName: {}, code: null });
  log.append(closed);
  assert.deepEqual(log.usageToday('beta'), { runs: 1, costUsd: 0, tokens: 150 });
  log.append(closed);
  assert.equal(log.usageToday('beta').tokens, 300, 'también lo sumado en memoria');
  assert.equal(quotaExhausted({ tokensPerDay: 301 }, log.usageToday('beta')), null);
  assert.equal(quotaExhausted({ tokensPerDay: 300 }, log.usageToday('beta')), '300/300 tokens');
  assert.equal(quotaExhausted({}, log.usageToday('beta')), null);
});

test('un backend sin coste en usd no se ofrece a una plataforma con tope solo en usd, y dice por qué', () => {
  const driver = (id: string, extra: Partial<AgentDriver> = {}): AgentDriver => ({ id, command: id, version: '1', detect: async () => {}, start: () => {}, capabilities: () => ['prompt'], prepare: () => ({ dispose: () => {} }), run: async () => assert.fail('no corre'), ...extra });
  const registry = new DriverRegistry([driver('claude_code'), driver('codex', { unpriced: true }), driver('opencode')]);
  assert.deepEqual(registry.announce(FACTS)?.map((b) => b.unsupported ?? null), [null, null, null]);
  assert.deepEqual(registry.announce(FACTS, true)?.map((b) => [b.id, b.unsupported ?? null]), [['claude_code', null], ['opencode', null], ['codex', UNBUDGETED]]);
});

// --- slash commands ---

test('codex: las skills de la persona y las de cada checkout, sin las empaquetadas ni las apagadas', () => {
  const skill = (name: string, scope: string, extra: object = {}): object => ({ name, scope, enabled: true, description: `hace\n ${name}`, path: `/x/${name}/SKILL.md`, ...extra });
  const result = {
    data: [
      { cwd: '/w/api', errors: [], skills: [skill('mia', 'user'), skill('del-repo', 'repo'), skill('de-serie', 'system'), skill('apagada', 'user', { enabled: false }), skill('con espacio', 'user')] },
      { cwd: '/w/web', errors: [], skills: [skill('mia', 'user', { interface: { shortDescription: 'corta' } })] },
    ],
  };
  const read = boundedSlash(codexSlashOf(result, [{ repo: 'org/api', dir: '/w/api' }, { repo: 'org/web', dir: '/w/web' }]));
  assert.deepEqual(read.user.map((c) => [c.name, c.scope]), [['mia', 'user']]);
  assert.deepEqual(read.repos, [{ repo: 'org/api', commands: [{ name: 'del-repo', description: 'hace del-repo', argumentHint: null, scope: 'project' }] }], 'sin skills propias, el repo no sale');
  assert.deepEqual(codexSlashOf({ nada: 1 }, []), { user: [], repos: [] });
});

test('opencode: solo lo que tiene fichero de la persona; los integrados, fuera', () => {
  const home = path.join(tmp, 'oc');
  const config = path.join(home, '.config', 'opencode');
  [path.join(config, 'commands'), path.join(config, 'skills', 'mi-skill'), path.join(home, '.agents', 'skills', 'compartida'), path.join(config, 'skills', 'vacia')].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  fs.writeFileSync(path.join(config, 'commands', 'despliega.md'), 'x');
  [path.join(config, 'skills', 'mi-skill'), path.join(home, '.agents', 'skills', 'compartida')].forEach((d) => fs.writeFileSync(path.join(d, 'SKILL.md'), 'x'));
  const own = opencodeOwnCommands({}, home);
  assert.deepEqual([...own].sort(), ['compartida', 'despliega', 'mi-skill']);
  const names = ['init', 'compact', 'despliega', 'mi-skill', 'vacia'].map((name) => ({ name, description: name }));
  assert.deepEqual(opencodeSlashOf(names, own).map((c) => c.name), ['despliega', 'mi-skill']);
});

test('una descripción de la persona va en una línea, recortada y enmascarada', () => {
  assert.equal(slashCommand('x', 'usa ghp_abcdefghijklmnopqrstuvwxyz0123456789AB', 'user')?.description?.includes('ghp_'), false);
  assert.ok(slashCommand('x', 'y'.repeat(2000), 'user')!.description!.length <= 240);
  assert.equal(slashCommand('../x', null, 'user'), null);
});

test('el catálogo guarda los de otros backends aparte: sobreviven a un reinicio y a un run de claude', () => {
  const file = path.join(tmp, 'slash.json');
  const catalog = new SlashCommandCatalog(file);
  const cmd = slashCommand('mia', 'd', 'user')!;
  assert.equal(catalog.recordBackend('codex', { user: [cmd], repos: [] }), true);
  assert.equal(catalog.recordBackend('codex', { user: [cmd], repos: [] }), false, 'sin cambios no se vuelve a subir');
  catalog.record({ edit: false, repo: null, commands: [slashCommand('bugfix', null, 'user')!] });
  const reloaded = new SlashCommandCatalog(file).pending()!.catalog as { user: unknown[]; backends?: unknown };
  assert.equal(reloaded.user.length, 1);
  assert.deepEqual(reloaded.backends, [{ backend: 'codex', user: [cmd], repos: [] }]);
  assert.equal(catalog.recordBackend('codex', { user: [], repos: [] }), true);
  assert.ok(!('backends' in catalog.pending()!.catalog), 'sin ninguno, el cuerpo de siempre');
});

// --- aws ---

// un `aws` falso que contesta `script` (shell).
function fakeAws(name: string, script: string): void {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'aws'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
}

test('aws: las credenciales del perfil del run en el env y ninguna ruta de config', async () => {
  fakeAws('aws-ok', `[ "$2" = get ] && { echo eu-west-1; exit; }\necho '{"Version":1,"AccessKeyId":"AKIA1","SecretAccessKey":"${SECRET}","SessionToken":"tok","Expiration":"2030-01-01T10:00:00Z","p":"'"$AWS_PROFILE"'"}'`);
  const { env, note } = await awsSegmentEnv({ ...process.env, AWS_PROFILE: 'pro' });
  assert.deepEqual([env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY, env.AWS_SESSION_TOKEN, env.AWS_DEFAULT_REGION], ['AKIA1', SECRET, 'tok', 'eu-west-1']);
  assert.deepEqual([env.AWS_CONFIG_FILE, env.AWS_SHARED_CREDENTIALS_FILE, env.AWS_PROFILE], ['/dev/null', '/dev/null', undefined]);
  assert.ok('AWS_PROFILE' in env, 'el perfil se quita: apuntaría a un ~/.aws tapado');
  assert.ok(!note.includes(SECRET) && /válidas hasta/.test(note));
});

test('aws: si no se pueden exportar, el run sigue sin ella y la nota no copia la salida de la cli', async () => {
  fakeAws('aws-ko', `echo "${SECRET}" >&2; exit 255`);
  const { env, note } = await awsSegmentEnv(process.env);
  assert.deepEqual(env, {});
  assert.ok(!note.includes(SECRET) && /sin aws/.test(note));
});

test('aws: solo con su grant, en edición y con red; el plan la admite solo si alguien la sirve', () => {
  assert.equal(wantsAws(toolset({ grants: [AWS_GRANT] })), true);
  assert.equal(wantsAws(toolset()), false);
  assert.equal(wantsAws(toolset({ grants: [AWS_GRANT], vcsPush: false })), false);
  assert.equal(wantsAws(toolset({ grants: [AWS_GRANT], fsWrite: false, shell: 'none' })), false);
  assert.deepEqual(codexGaps(toolset({ grants: [AWS_GRANT] }), ['/d'], []), ['grant:aws'], 'en sombra, un hueco');
  assert.deepEqual(codexGaps(toolset({ grants: [AWS_GRANT] }), ['/d'], [], false, ['aws']), []);
  assert.deepEqual(opencodeGaps(toolset({ grants: [AWS_GRANT] })), []);
  assert.deepEqual(opencodeGaps(toolset({ grants: [{ type: 'browser', key: 'jira', access: 'read' }] })), ['grant:browser']);
});

// --- tools de los recursos ---

// un servidor mcp stdio: `ver` devuelve una imagen, `session` no se concede, y al cerrarle stdin deja su marca.
const SERVER = `
const fs=require('fs'),rl=require('readline').createInterface({input:process.stdin});
const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
process.stdout.write('arranca\\n');
rl.on('line',l=>{const m=JSON.parse(l);
 if(m.method==='initialize')send(m.id,{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'x'}});
 else if(m.method==='tools/list')send(m.id,{tools:[{name:'ver',description:'mira',inputSchema:{type:'object'}},{name:'session',inputSchema:{type:'object'}}]});
 else if(m.method==='tools/call')send(m.id,{content:[{type:'text',text:m.params.name+':'+process.env.MARK+':'+m.params.arguments.q},{type:'image',data:'QUJD',mimeType:'image/png'},{type:'image',data:'x',mimeType:'text/html'}]});});
rl.on('close',()=>{fs.writeFileSync(process.env.CLOSED,'1');process.exit()});`;

const resourceMcp = (closed: string, code = SERVER): RunMcp => ({
  servers: { res_browser_jira: { type: 'stdio', command: process.execPath, args: ['-e', code], env: { MARK: 'm1', CLOSED: closed } } },
  allowed: ['mcp__res_browser_jira__ver'],
  deny: ['mcp__res_browser_jira__session'],
});

test('recursos: el daemon lanza su servidor, da solo las tools permitidas, pasa las imágenes y lo deja cerrarse solo', async () => {
  const closed = path.join(tmp, 'closed');
  const local = (await LocalMcpTools.open(resourceMcp(closed), process.env))!;
  assert.deepEqual(local.tools.map((t) => t.name), ['res_browser_jira__ver']);
  const handle = localToolHandler(local);
  const call = { threadId: 't', turnId: 'u', callId: 'c', tool: 'res_browser_jira__ver', arguments: { q: 7 } };
  assert.deepEqual(await handle(call), {
    contentItems: [{ type: 'inputText', text: 'ver:m1:7' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' }, { type: 'inputText', text: '[contenido image omitido]' }],
    success: true,
  });
  await assert.rejects(handle({ ...call, tool: 'res_browser_jira__session' }), /no es de este run/);
  await local.close();
  await local.close();
  assert.ok(fs.existsSync(closed), 'le dio tiempo a guardar');
  await assert.rejects(local.call('res_browser_jira__ver', {}), /se cerró/);
});

test('recursos: en el feed se llaman como en claude', () => {
  const item = { id: 'd1', type: 'dynamicToolCall', tool: 'res_browser_jira__click', arguments: { selector: '#ok' } };
  const events = codexFeedEvents('item/started', { threadId: 't', turnId: 'u', item }, { cwd: '/w', platformServer: 'duckhunt' } as FeedContext);
  assert.deepEqual(events.map((e) => (e as { tool?: string }).tool), ['mcp__res_browser_jira__click']);
});

test('recursos: sin ninguno no hay nada que servir; uno que no arranca lanza', async () => {
  assert.equal(await LocalMcpTools.open({ servers: {}, allowed: [], deny: [] }, process.env), null);
  await assert.rejects(LocalMcpTools.open(resourceMcp(path.join(tmp, 'no'), 'process.exit(3)'), process.env), /se cerró/);
});
