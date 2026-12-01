// el canal del token per-run de claude y las claves de otros vendors (t#652): qué canal usa un segmento según la config y
// el cli (solo una versión verificada sale de legacy), el argv y el env de cada uno (el endurecido: prompt por stdin,
// permisos por stdio, sin MCP_TOOL_TIMEOUT), el mcp-config endurecido sin token, la espera de permiso que se aborta y el
// filtro de claves por modo.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildClaudeArgs, claudeRunEnv, MCP_TOOL_TIMEOUT_ENV, type ClaudeArgsInput } from '../src/claude-args.js';
import { CLAUDE_TOKEN_CHANNEL, HARDENED_CHANNEL_MIN_VERSION, resolveTokenChannel } from '../src/claude-token-channel.js';
import { OPTIONAL_FLAGS, type OptionalFlag } from '../src/claude.js';
import { askPermission, type PermissionTiming } from '../src/permission-server.js';
import { LEGACY_PLATFORM_ID } from '../src/paths.js';
import { writeRunMcpConfig } from '../src/run-mcp-config.js';
import { scrubVendorKeys, VENDOR_KEY_SCRUB, vendorKeyScrubOf } from '../src/vendor-keys.js';
import { AGENT_PERMISSION_TOOL_ID } from '../src/vendor/runner-protocol/index.js';

const TOKEN = 'dho_run_token';
const ALL_FLAGS: ReadonlySet<OptionalFlag> = new Set(OPTIONAL_FLAGS);
const VERIFIED = `${HARDENED_CHANNEL_MIN_VERSION} (Claude Code)`;
const PERMISSIONS = { url: 'http://duckhunt.test/api/runner-permissions', ttlMs: 60_000, waitMs: 25_000 };

let home = '';
const savedHome = process.env.DUCKHUNT_RUNNER_HOME;
before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-token-'));
  process.env.DUCKHUNT_RUNNER_HOME = home;
});
after(() => {
  if (savedHome === undefined) delete process.env.DUCKHUNT_RUNNER_HOME;
  else process.env.DUCKHUNT_RUNNER_HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const args = (over: Partial<ClaudeArgsInput> = {}, permissions: typeof PERMISSIONS | null = PERMISSIONS): string[] =>
  buildClaudeArgs({
    claim: { tools: { allowed: ['Read'], disallowed: [] }, permissionMode: 'default', maxTurns: null, maxBudgetUsd: null, permissions: permissions ?? undefined, run: { kind: 'prompt', profile: 'edit', seed: null } },
    prompt: 'haz la tarea',
    mcpConfigFile: '/x/mcp.json',
    supported: ALL_FLAGS,
    resumeSessionId: null,
    skipPermissions: false,
    payingWithApiKey: false,
    runConfigDeny: ['Read(//x/run-config/**)'],
    permissionPromptTool: true,
    ...over,
  });
const flagValue = (argv: string[], flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);

test('canal: hardened sin config (0.43.0) y legacy solo si se pide; hardened solo con un cli verificado y --input-format; un valor desconocido, legacy con aviso', () => {
  assert.deepEqual(resolveTokenChannel(undefined, VERIFIED, ALL_FLAGS), { channel: CLAUDE_TOKEN_CHANNEL.hardened, warning: null });
  assert.deepEqual(resolveTokenChannel('legacy', VERIFIED, ALL_FLAGS), { channel: CLAUDE_TOKEN_CHANNEL.legacy, warning: null });
  assert.equal(resolveTokenChannel(undefined, '2.1.331 (Claude Code)', ALL_FLAGS).channel, CLAUDE_TOKEN_CHANNEL.legacy, 'un cli sin verificar sigue en legacy');
  assert.deepEqual(resolveTokenChannel('hardened', VERIFIED, ALL_FLAGS), { channel: CLAUDE_TOKEN_CHANNEL.hardened, warning: null });
  assert.equal(resolveTokenChannel('hardened', '2.1.331 (Claude Code)', ALL_FLAGS).channel, CLAUDE_TOKEN_CHANNEL.legacy);
  assert.match(resolveTokenChannel('hardened', '2.1.331 (Claude Code)', ALL_FLAGS).warning ?? '', /2\.1\.332/);
  assert.equal(resolveTokenChannel('hardened', null, ALL_FLAGS).channel, CLAUDE_TOKEN_CHANNEL.legacy);
  const noInput = new Set(OPTIONAL_FLAGS.filter((f) => f !== '--input-format'));
  assert.equal(resolveTokenChannel('hardened', VERIFIED, noInput).channel, CLAUDE_TOKEN_CHANNEL.legacy);
  assert.equal(resolveTokenChannel('blindado', VERIFIED, ALL_FLAGS).channel, CLAUDE_TOKEN_CHANNEL.legacy);
  assert.notEqual(resolveTokenChannel('blindado', VERIFIED, ALL_FLAGS).warning, null);
});

test('argv: hardened lleva stdin en stream-json sin el prompt tras `--` y los permisos por stdio; legacy, el de siempre', () => {
  const legacy = args();
  assert.equal(flagValue(legacy, '--permission-prompt-tool'), AGENT_PERMISSION_TOOL_ID);
  assert.deepEqual(legacy.slice(-2), ['--', 'haz la tarea']);
  assert.ok(!legacy.includes('--input-format'));
  const hardened = args({ tokenChannel: CLAUDE_TOKEN_CHANNEL.hardened });
  assert.equal(flagValue(hardened, '--permission-prompt-tool'), 'stdio');
  assert.equal(flagValue(hardened, '--input-format'), 'stream-json');
  assert.ok(!hardened.includes('--') && !hardened.includes('haz la tarea'), 'el prompt va por stdin');
  // sin permissions (kit fijo o bypass) no pregunta, pero el prompt sigue yendo por stdin.
  const fixed = args({ tokenChannel: CLAUDE_TOKEN_CHANNEL.hardened }, null);
  assert.ok(!fixed.includes('--permission-prompt-tool'));
  assert.equal(flagValue(fixed, '--input-format'), 'stream-json');
  // con el proceso vivo, una sola vez --input-format.
  assert.equal(args({ tokenChannel: CLAUDE_TOKEN_CHANNEL.hardened, liveInput: true }).filter((a) => a === '--input-format').length, 1);
  const noInput = new Set(OPTIONAL_FLAGS.filter((f) => f !== '--input-format'));
  assert.throws(() => args({ tokenChannel: CLAUDE_TOKEN_CHANNEL.hardened, supported: noInput }), /--input-format/);
});

test('env: hardened sin MCP_TOOL_TIMEOUT (no hay tool que esperar); el tier de subagentes, igual en los dos', () => {
  const claim = { permissions: PERMISSIONS, run: { subagents: { model: 'haiku', effort: null } } };
  assert.ok(MCP_TOOL_TIMEOUT_ENV in claudeRunEnv({}, claim));
  assert.deepEqual(claudeRunEnv({}, claim, CLAUDE_TOKEN_CHANNEL.hardened), { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' });
});

test('mcp-config: hardened, los servidores de la plataforma como sdk y sin token; legacy, con la cabecera', () => {
  const mcp = { serverName: 'duckhunt', url: 'http://duckhunt.test/mcp', token: TOKEN, expiresAt: 0 };
  const extra = [{ ...mcp, serverName: 'otra', token: 'dho_otro' }];
  const hardened = fs.readFileSync(writeRunMcpConfig('77', mcp, LEGACY_PLATFORM_ID, extra, {}, CLAUDE_TOKEN_CHANNEL.hardened), 'utf8');
  assert.deepEqual(JSON.parse(hardened), { mcpServers: { duckhunt: { type: 'sdk', name: 'duckhunt' }, otra: { type: 'sdk', name: 'otra' } } });
  assert.ok(!hardened.includes(TOKEN) && !hardened.includes('dho_otro'));
  assert.ok(fs.readFileSync(writeRunMcpConfig('78', mcp, LEGACY_PLATFORM_ID), 'utf8').includes(`Bearer ${TOKEN}`));
});

test('permiso en proceso: la señal corta la espera de una decisión pendiente con un deny', async (t) => {
  t.mock.method(console, 'error', () => {});
  const timing: PermissionTiming = { graceMs: 0, retryMinMs: 10, retryMaxMs: 40, requestMarginMs: 2_000 };
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async () => (polls++, Response.json({ id: 3, decision: null, message: null })));
  const abort = new AbortController();
  const answer = askPermission({ tool_name: 'Bash', input: { command: 'touch x' } }, { url: PERMISSIONS.url, token: TOKEN, segment: 1, ttlMs: 60_000, waitMs: 5 }, timing, abort.signal);
  await new Promise((r) => setTimeout(r, 60));
  abort.abort();
  const settled = await answer;
  assert.equal(settled.behavior, 'deny');
  const after = polls;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(polls, after, 'tras abortar no consulta más');
});

test('claves de otros vendors: off no toca nada; shadow solo las nombra; read las quita de la lectura y no de la edición', () => {
  const env = { PATH: '/bin', OPENAI_API_KEY: 'sk', GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' };
  assert.deepEqual(scrubVendorKeys(env, VENDOR_KEY_SCRUB.off, true), { env, dropped: [], shadow: [] });
  assert.deepEqual(scrubVendorKeys(env, VENDOR_KEY_SCRUB.shadow, true), { env, dropped: [], shadow: ['OPENAI_API_KEY', 'GEMINI_API_KEY'] });
  assert.deepEqual(scrubVendorKeys(env, VENDOR_KEY_SCRUB.read, true), { env: { PATH: '/bin', ANTHROPIC_API_KEY: 'a' }, dropped: ['OPENAI_API_KEY', 'GEMINI_API_KEY'], shadow: [] });
  assert.deepEqual(scrubVendorKeys(env, VENDOR_KEY_SCRUB.read, false), { env, dropped: [], shadow: [] });
  assert.deepEqual(vendorKeyScrubOf(undefined), { mode: VENDOR_KEY_SCRUB.off, warning: null });
  assert.equal(vendorKeyScrubOf('read').mode, VENDOR_KEY_SCRUB.read);
  assert.equal(vendorKeyScrubOf('read_unattended').mode, VENDOR_KEY_SCRUB.off);
  assert.notEqual(vendorKeyScrubOf('read_unattended').warning, null);
});
