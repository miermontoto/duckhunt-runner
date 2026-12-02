// la reparación del entorno (t#784, isolation repair): el claim solo la acepta en un prompt run en edición con repo, su
// repo entra como el checkout tal cual por --add-dir (sin git, con turno exclusivo) y con las notas que el agente
// necesita, el cli va con solo los settings del usuario y sin poder borrar ni podar, y la máquina la anuncia.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { announcedCapabilities } from '../src/announced-capabilities.js';
import { buildClaudeArgs, ENV_REPAIR_DENY } from '../src/claude-args.js';
import { parseClaim } from '../src/claim.js';
import { OPTIONAL_FLAGS } from '../src/claude.js';
import { KeyedMutex } from '../src/keyed-mutex.js';
import { LEGACY_PLATFORM_ID, worktreesDir } from '../src/paths.js';
import { legacyRequests, legacyScratchExclusive } from '../src/resources/legacy.js';
import { REPO_PARAM, REPO_WORKTREE, repoProvider } from '../src/resources/repo/provider.js';
import { ORPHANED_WORKTREES_DIR } from '../src/resources/repo/worktree.js';
import type { RunContext } from '../src/resources/types.js';
import { RUN_ORPHANED_WORKTREES_DIR, RUNNER_CAPABILITY } from '../src/vendor/runner-protocol/index.js';

const REPO = 'org/app';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-repair-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const rawClaim = (run: Record<string, unknown> = {}): Record<string, unknown> => ({
  run: { id: 91, kind: 'prompt', entryId: 5, workspaceId: 1, repo: REPO, branch: null, repoSource: 'explicit', repoAvailable: true, aws: null, sessionId: null, parentRunId: null, profile: 'edit', isolation: 'repair', ...run },
  prompt: 'repara',
  fallbackPrompt: null,
  tier: 'investigate',
  tools: { allowed: ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'], disallowed: ['NotebookEdit', 'WebFetch', 'WebSearch', 'Bash(git push*)'] },
  permissionMode: 'dontAsk',
  maxTurns: null,
  maxBudgetUsd: null,
  timeoutMs: 1_800_000,
  heartbeatMs: 20_000,
  events: { enabled: true, nextSeq: 1, flushMs: 1000, flushCount: 20, batchMax: 50, bodyMaxChars: 4000, toolArgMaxChars: 200 },
  mcp: { serverName: 'duckhunt', url: 'https://duckhunt.example/mcp', token: 'dho_x', expiresAt: 1 },
});

test('el claim: repair solo en edición y con repo; un daemon la mantiene fuera del scratch exclusivo', () => {
  const run = parseClaim(rawClaim()).run;
  assert.equal(run.isolation, 'repair');
  assert.equal(legacyScratchExclusive(run), false, 'no espera a una conversación larga en el scratch');
  assert.deepEqual(legacyRequests(run)[0]?.params[REPO_PARAM.worktree], REPO_WORKTREE.repair);
  const readOnly = { ...rawClaim({ profile: 'read' }), tools: { allowed: ['Read', 'Grep', 'Glob'], disallowed: [] } };
  assert.throws(() => parseClaim(readOnly), /reparación del entorno/);
  assert.throws(() => parseClaim(rawClaim({ repo: null })), /reparación del entorno/);
  assert.equal(parseClaim(rawClaim({ kind: 'investigate', profile: undefined })).run.isolation, 'worktree', 'un run de reglas no repara');
  assert.equal(ORPHANED_WORKTREES_DIR, RUN_ORPHANED_WORKTREES_DIR, 'la carpeta de apartados es la del protocolo');
});

test('el repo: el checkout tal cual por --add-dir, con turno exclusivo y las notas de esta máquina', async () => {
  const checkout = path.join(root, 'app');
  const dir = worktreesDir(checkout, LEGACY_PLATFORM_ID);
  ['conv-7', 'conv-8', 'run-9', 'conv-91'].forEach((name) => fs.mkdirSync(path.join(dir, name), { recursive: true }));
  const ctx: RunContext = { platform: LEGACY_PLATFORM_ID, runId: '91', env: { PATH: '/bin' }, gitLocks: new KeyedMutex(), inFlight: new Set(['8', '9', '91']) };
  const m = await repoProvider.materialize({ type: 'repo', key: REPO, access: 'full', params: { [REPO_PARAM.worktree]: REPO_WORKTREE.repair } }, { path: checkout }, ctx);
  assert.equal(m.cwd, undefined, 'el cwd es el scratch');
  assert.deepEqual(m.addDir, { key: REPO, dir: path.resolve(checkout), readOnly: false, checkout: true });
  assert.deepEqual(m.locks, [{ key: path.resolve(checkout), waitNote: m.locks?.[0]?.waitNote }]);
  const notes = (m.agentNotes ?? []).join('\n');
  assert.ok(notes.includes(path.resolve(checkout)) && notes.includes(dir));
  assert.match(notes, /no los toques\): conv-8, run-9\./, 'los de otros runs en vuelo; ni el suyo ni los parados');
  assert.ok(notes.includes(path.join(dir, ORPHANED_WORKTREES_DIR)));
  const idle = await repoProvider.materialize({ type: 'repo', key: REPO, access: 'full', params: { [REPO_PARAM.worktree]: REPO_WORKTREE.repair } }, { path: checkout }, { ...ctx, inFlight: undefined });
  assert.match((idle.agentNotes ?? []).join('\n'), /ningún otro run/);
});

test('el cli: solo settings del usuario y nada que borre, pode o salga de la máquina, con cualquier kit', () => {
  const args = buildClaudeArgs({
    claim: parseClaim(rawClaim()),
    prompt: 'repara',
    mcpConfigFile: '/tmp/mcp.json',
    supported: new Set(OPTIONAL_FLAGS),
    resumeSessionId: null,
    skipPermissions: false,
    payingWithApiKey: false,
    runConfigDeny: ['Read(//tmp/run-config/**)'],
    addDirs: ['/tmp/app'],
  });
  assert.deepEqual(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2), ['--setting-sources', 'user']);
  const deny = args[args.indexOf('--disallowedTools') + 1]!.split(',');
  ['Bash(rm*)', 'Bash(git clean*)', 'Bash(git worktree prune*)', 'Bash(git worktree remove*)', 'Bash(git reset*)', 'Bash(git stash*)', 'Bash(git push*)', 'Bash(sudo*)', 'Bash(find * -delete*)'].forEach((rule) =>
    assert.ok(deny.includes(rule), rule),
  );
  assert.ok(ENV_REPAIR_DENY.every((rule) => deny.includes(rule)));
  assert.ok(args.includes('--add-dir'));
  const plain = buildClaudeArgs({
    claim: parseClaim(rawClaim({ isolation: 'worktree' })),
    prompt: 'x',
    mcpConfigFile: '/tmp/mcp.json',
    supported: new Set(OPTIONAL_FLAGS),
    resumeSessionId: null,
    skipPermissions: false,
    payingWithApiKey: false,
    runConfigDeny: ['Read(//tmp/run-config/**)'],
  });
  assert.ok(!plain.includes('--setting-sources') && !plain[plain.indexOf('--disallowedTools') + 1]!.includes('Bash(rm*)'), 'una edición normal, como siempre');
});

test('la máquina anuncia env_repair con prompt y --add-dir, tras end_turn (no depende de la versión del cli)', () => {
  const all = announcedCapabilities({ supported: new Set(OPTIONAL_FLAGS), claudeVersion: '2.1.330', hasAws: false });
  assert.equal(all[all.indexOf(RUNNER_CAPABILITY.endTurn) + 1], RUNNER_CAPABILITY.envRepair);
  const noAddDir = announcedCapabilities({ supported: new Set(OPTIONAL_FLAGS.filter((f) => f !== '--add-dir')), claudeVersion: '2.1.330', hasAws: false });
  assert.ok(!noAddDir.includes(RUNNER_CAPABILITY.envRepair));
});
