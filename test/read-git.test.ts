// ramas en lectura (t#738, read-git.ts): lo que el hook decide de cada comando (casos adversarios incluidos), su salida
// para el cli, la entrada mínima, el bloque readGit del claim, la capability y los settings del segmento. y que el comando
// reescrito cambia de rama de verdad sin ejecutar los hooks del repo.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { announcedCapabilities } from '../src/announced-capabilities.js';
import { segmentSettings } from '../src/backends/claude/claude-driver.js';
import { parseClaim } from '../src/claim.js';
import { OPTIONAL_FLAGS, READ_GIT_CLI_MIN_VERSION } from '../src/claude.js';
import { readGitDecision, readGitOutput, type ReadGitDecision } from '../src/read-git.js';

const HOOK_ENTRY = fileURLToPath(new URL('../src/read-git-hook.js', import.meta.url));
const ALL_FLAGS = new Set(OPTIONAL_FLAGS);

let tmp = '';
let wt = '';
let other = '';
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'duckhunt-runner-read-git-')));
  wt = path.join(tmp, 'checkout', '.duckhunt', 'worktrees', 'conv-88');
  other = path.join(tmp, 'checkout', '.duckhunt', 'worktrees', 'conv-89');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.mkdirSync(other, { recursive: true });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const q = (s: string): string => `'${s}'`;
const base = (sub: string): string[] => [
  'git', '-C', wt, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
  ...(sub === 'fetch' ? ['-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', '-c', 'fetch.recurseSubmodules=false'] : ['-c', 'core.symlinks=false']),
  sub,
];
const allowed = (sub: string, ...args: string[]): ReadGitDecision => {
  const words = [...base(sub), ...args, ...(sub === 'checkout' ? ['--'] : [])].map(q).join(' ');
  return { kind: 'allow', command: sub === 'fetch' ? words : `GIT_LFS_SKIP_SMUDGE=1 ${words}` };
};
const decide = (command: string, cwd: string | null = wt): ReadGitDecision => readGitDecision(command, cwd, wt);

test('lo que no nombra git fetch/switch/checkout no es cosa del hook: decide la shell de lectura del cli', () => {
  ['git log --oneline -5', 'git status', 'git diff main...feat/x', 'ls && git status', 'git log | grep checkout', 'grep -r "git switch" docs', 'cat README.md', 'git show HEAD:src/a.ts', 'git branch -a'].forEach((c) =>
    assert.deepEqual(decide(c), { kind: 'none' }, c),
  );
});

test('sueltos, con opciones conocidas y en el worktree: allow, reescritos con -C y los hooks del repo apagados', () => {
  assert.deepEqual(decide('git switch -c y origin/y'), allowed('switch', '-c', 'y', 'origin/y'));
  assert.deepEqual(decide('git fetch origin feat/x'), allowed('fetch', 'origin', 'feat/x'));
  assert.deepEqual(decide('git fetch'), allowed('fetch'));
  assert.deepEqual(decide('git fetch --prune --depth=50 origin'), allowed('fetch', '--prune', '--depth=50', 'origin'));
  assert.deepEqual(decide('git fetch --all --tags'), allowed('fetch', '--all', '--tags'));
  assert.deepEqual(decide('git checkout main'), allowed('checkout', 'main'));
  assert.deepEqual(decide('git checkout -b z origin/z'), allowed('checkout', '-b', 'z', 'origin/z'));
  assert.deepEqual(decide('git checkout -'), allowed('checkout', '-'));
  assert.deepEqual(decide('git switch --detach HEAD~2'), allowed('switch', '--detach', 'HEAD~2'));
  assert.deepEqual(decide("git switch 'feat/año'"), allowed('switch', 'feat/año'));
  assert.deepEqual(decide('git checkout "@{-1}"'), allowed('checkout', '@{-1}'));
  // la shell en un subdirectorio del worktree también vale: el comando reescrito fija la raíz.
  assert.deepEqual(decide('git switch y', path.join(wt, 'src')), allowed('switch', 'y'));
});

test('casos adversarios: deny con el motivo, nunca allow', () => {
  const denied = [
    'cd /x && git switch y',
    '(cd /x && git switch y)',
    'pushd /x; git switch y',
    'git -C /x switch y',
    'git --git-dir=/x/.git checkout y',
    'git --work-tree=/x checkout y',
    'git -c core.hooksPath=/tmp/evil switch y',
    'GIT_DIR=/x git checkout y',
    'env GIT_DIR=/x git switch y',
    'git fetch --upload-pack=evil origin',
    'git fetch --upload-p=evil origin',
    'git fetch -u origin',
    'git fetch origin main:main',
    'git fetch origin +refs/heads/x',
    'git fetch /tmp/evil',
    'git fetch ext::sh',
    'git fetch https://evil.example/repo.git',
    'git checkout y; rm -rf .',
    'git checkout y && rm -rf .',
    'git switch y | tee out',
    'git switch y > out',
    'git switch y\nrm -rf .',
    'git switch $(cat x)',
    'git switch "$BRANCH"',
    'git switch `cat x`',
    'git switch ~/x',
    'git switch --recurse-submodules y',
    'git switch -f y',
    'git switch --discard-changes y',
    'git switch -m y',
    'git switch -C main origin/x',
    'git switch --orphan y',
    'git switch --ignore-other-worktrees y',
    'git checkout -B main origin/x',
    'git checkout -f y',
    'git checkout -- src/a.ts',
    'git checkout y src/a.ts',
    'git checkout -qf y',
    'git switch -c',
    'git switch -c -x',
    'git fetch --exec=evil origin',
  ];
  denied.forEach((c) => {
    const d = decide(c);
    assert.equal(d.kind, 'deny', c);
    assert.match((d as { reason: string }).reason, /solo se permiten git fetch, switch, checkout sueltos/, c);
  });
});

test('fuera del worktree, en el de otra conversación o sin cwd: deny', () => {
  [tmp, other, path.join(tmp, 'checkout'), '/', null, path.join(tmp, 'no-existe')].forEach((cwd) =>
    assert.equal(decide('git switch y', cwd).kind, 'deny', String(cwd)),
  );
  // un symlink dentro del worktree que sale: se mira el realpath.
  const link = path.join(wt, 'fuera');
  fs.symlinkSync(other, link);
  try {
    assert.equal(decide('git switch y', link).kind, 'deny');
  } finally {
    fs.rmSync(link);
  }
});

const hookInput = (command: string, cwd: string | null = wt, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: 's', cwd, permission_mode: 'dontAsk', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'd' }, tool_use_id: 't', ...extra });

test('la salida del hook: allow con updatedInput (el resto de la entrada intacto), deny con motivo, y nada en lo demás', () => {
  const allow = JSON.parse(readGitOutput(hookInput('git switch y'), wt)!);
  assert.equal(allow.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(allow.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(allow.hookSpecificOutput.updatedInput, { command: (allowed('switch', 'y') as { command: string }).command, description: 'd' });
  const denied = JSON.parse(readGitOutput(hookInput('cd /x && git switch y'), wt)!);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(typeof denied.hookSpecificOutput.permissionDecisionReason, 'string');
  assert.equal(readGitOutput(hookInput('git log'), wt), null);
  assert.equal(readGitOutput(hookInput('git switch y', wt, { tool_name: 'Read' }), wt), null);
  assert.equal(readGitOutput(hookInput('git switch y', wt, { hook_event_name: 'PostToolUse' }), wt), null);
  assert.equal(readGitOutput('no es json', wt), null);
  assert.equal(JSON.parse(readGitOutput(hookInput('git switch y', null), wt)!).hookSpecificOutput.permissionDecision, 'deny', 'sin cwd, fail-closed');
});

test('la entrada mínima del hook: lee stdin y el worktree del argv; sin argv o sin entrada, nada y sale con 0', () => {
  const run = (input: string, args: string[] = [wt]): string => execFileSync(process.execPath, [HOOK_ENTRY, ...args], { input, encoding: 'utf8' });
  assert.equal(JSON.parse(run(hookInput('git fetch origin'))).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(run(hookInput('git status')), '');
  assert.equal(run(hookInput('git fetch origin'), []), '');
  assert.equal(run(''), '');
});

test('el comando reescrito cambia de rama en el worktree sin ejecutar los hooks del repo (post-checkout)', () => {
  const repo = path.join(tmp, 'repo');
  // sin la config global ni la del sistema de quien corre los tests (un core.hooksPath global falsearía la sonda).
  const env = { ...process.env, HOME: tmp, XDG_CONFIG_HOME: tmp, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env }).trim();
  const sh = (command: string): string => execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env, stdio: 'pipe' });
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('branch', 'other');
  const marker = path.join(tmp, 'hook-ran');
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const d = readGitDecision('git switch other', repo, repo);
  assert.equal(d.kind, 'allow');
  sh((d as { command: string }).command);
  assert.equal(git('branch', '--show-current'), 'other');
  assert.equal(fs.existsSync(marker), false, 'el hook del repo no corrió');
  // el mismo cambio sin reescribir sí lo ejecuta (la sonda es buena).
  git('switch', '-q', 'main');
  assert.equal(fs.existsSync(marker), true);
  // checkout con `--` al final: lo que parece una rama y es una ruta no se restaura (no descarta trabajo).
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'dos');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1');
  git('add', 'a.txt');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'trabajo sin commitear');
  ['git checkout a.txt', 'git checkout .'].forEach((c) => {
    const p = readGitDecision(c, repo, repo);
    assert.equal(p.kind, 'allow', `${c}: parece una rama y pasa, pero git la rechaza con \`--\``);
    assert.throws(() => sh((p as { command: string }).command), c);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'trabajo sin commitear', c);
  });
});

const rawClaim = (run: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  run: { id: 88, kind: 'prompt', entryId: 5, workspaceId: 1, repo: 'org/app', branch: 'main', repoSource: 'explicit', repoAvailable: true, aws: null, sessionId: null, parentRunId: null, profile: 'read', isolation: 'worktree', ...run },
  prompt: 'mira la rama',
  fallbackPrompt: null,
  tier: 'act',
  tools: { allowed: ['Read', 'Grep', 'Glob'], disallowed: ['NotebookEdit'] },
  permissionMode: 'dontAsk',
  maxTurns: null,
  maxBudgetUsd: null,
  timeoutMs: 1_800_000,
  heartbeatMs: 20_000,
  events: null,
  mcp: { serverName: 'duckhunt', url: 'https://duckhunt.example/mcp', token: 'dho_x', expiresAt: 1 },
  readGit: true,
  ...extra,
});

test('claim: readGit solo en un prompt run de lectura con repo en su worktree; en otro, ignorado con aviso', () => {
  assert.equal(parseClaim(rawClaim()).readGit, true);
  assert.equal('readGit' in parseClaim(rawClaim({}, { readGit: undefined })), false);
  [{ isolation: 'checkout' }, { repo: null, isolation: null }].forEach((run) => {
    const c = parseClaim(rawClaim(run));
    assert.equal('readGit' in c, false, JSON.stringify(run));
    assert.ok(c.warnings.some((w) => w.startsWith('readGit ignorado')));
  });
  assert.equal('readGit' in parseClaim(rawClaim({}, { readGit: 'sí' })), false, 'un valor raro no tumba el claim');
});

test('capability read_git: con --settings y un cli que cumple el hook, al final', () => {
  const caps = (claudeVersion: string | null, supported = ALL_FLAGS): string[] => announcedCapabilities({ hasAws: false, supported, claudeVersion });
  assert.equal(caps(`${READ_GIT_CLI_MIN_VERSION} (Claude Code)`).at(-1), 'read_git');
  assert.ok(!caps('2.1.333 (Claude Code)').includes('read_git'));
  assert.ok(!caps(null).includes('read_git'));
  assert.ok(!caps(READ_GIT_CLI_MIN_VERSION, new Set(OPTIONAL_FLAGS.filter((f) => f !== '--settings'))).includes('read_git'));
});

test('settings del segmento: el hook solo en el worktree de la conversación, con shell de lectura y un cli que lo cumple', () => {
  const claim = parseClaim(rawClaim({}, { endTurn: { tools: ['mcp__duckhunt__duckhunt-run-reply'] } }));
  const cwd = { dir: wt, checkout: true, skipPermissions: false, conversationWorktree: true as const };
  const hooks = (s: object | null): string[] => Object.keys((s as { hooks?: object } | null)?.hooks ?? {});
  const full = segmentSettings(claim, cwd, READ_GIT_CLI_MIN_VERSION) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
  assert.deepEqual(hooks(full), ['PostToolUse', 'PreToolUse']);
  assert.equal(full.hooks.PreToolUse[0]!.matcher, '^Bash$');
  assert.equal(full.hooks.PreToolUse[0]!.hooks[0]!.command, `'${process.execPath}' '${HOOK_ENTRY}' '${wt}'`);
  // el checkout de la persona (o un cwd que no es el worktree de la conversación), un cli viejo o sin shell de lectura: no.
  assert.deepEqual(hooks(segmentSettings(claim, { dir: wt, checkout: true, skipPermissions: false }, READ_GIT_CLI_MIN_VERSION)), ['PostToolUse']);
  assert.deepEqual(hooks(segmentSettings(claim, cwd, '2.1.300')), ['PostToolUse']);
  const noShell = { ...claim, tools: { allowed: claim.tools.allowed, disallowed: [...claim.tools.disallowed, 'Bash'] } };
  assert.deepEqual(hooks(segmentSettings(noShell, cwd, READ_GIT_CLI_MIN_VERSION)), ['PostToolUse']);
  const { readGit: _readGit, endTurn: _endTurn, ...plain } = claim;
  assert.equal(segmentSettings(plain, cwd, READ_GIT_CLI_MIN_VERSION), null);
});
