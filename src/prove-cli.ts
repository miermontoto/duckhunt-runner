// `duckhunt-runner prove`: qué tests reconoce esta máquina en cada repo y encender o apagar en él la prueba de los arreglos de
// los agentes (proof-setup.ts). encender corre los tests una vez aquí mismo y guarda el resultado en la config: el daemon la
// recarga solo. no escribe nada en el repo.

import fs from 'node:fs';
import path from 'node:path';
import { loadStoredConfig, saveConfig, type ProofCheck, type RepoConfig, type RepoProve } from './config.js';
import { parseProveConfig } from './fix-proof.js';
import { messages } from './messages.js';
import { checkProof, provable, repoProofs, hasProveFile } from './proof-setup.js';
import { withoutProof } from './repo-commands.js';
import { sameRepoKey } from './repo-key.js';
import { inspectCheckouts } from './resources/repo/health.js';
import { scrubEnv } from './scrub-env.js';
import { PROVE_CONFIG_FILE, REPO_PROOF_STATE } from './vendor/runner-protocol/index.js';

const ACTION = { on: 'on', off: 'off' } as const;
const CONFIG_FLAG = '--config';

const text = () => messages().prove;

// el repo mapeado que se nombra: por su clave o, sin ella, el de la carpeta actual.
async function repoOf(repos: Readonly<Record<string, RepoConfig>>, name: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  const wanted = name ?? (await inspectCheckouts([process.cwd()], env))[0]?.key ?? null;
  const key = wanted === null ? undefined : Object.keys(repos).find((k) => sameRepoKey(k, wanted));
  if (key === undefined) throw new Error(wanted === null ? text().noRepoHere : text().notMapped(wanted));
  return key;
}

const setProve = (repo: string, change: (entry: RepoConfig) => RepoConfig): void =>
  void saveConfig((current) => (current.repos[repo] ? { repos: { ...current.repos, [repo]: change(current.repos[repo]) } } : null));

const outcome = (check: ProofCheck): string => (check.failure ? `✗ ${text().failure[check.failure]}` : `✓ ${text().works(check.tests, check.failed, check.seconds)}`);

async function list(repos: Readonly<Record<string, RepoConfig>>, env: NodeJS.ProcessEnv): Promise<void> {
  const m = text();
  const seen = await repoProofs(repos, () => false, env);
  const width = Math.max(...seen.map((p) => p.repo.length));
  seen.forEach((p) => {
    const tools = p.tools.join(', ') || (p.id === null ? m.unknown : m.ownCommands);
    const checked = repos[p.repo]?.prove?.checked;
    const state = p.state === REPO_PROOF_STATE.file ? m.file(PROVE_CONFIG_FILE) : p.state === REPO_PROOF_STATE.off ? `${m.off}  ${tools}` : `${m.on}  ${tools}${checked ? `  ${outcome(checked)}` : ''}`;
    console.log(`  ${p.repo.padEnd(width)}  ${state}`);
  });
  console.log(`\n${m.hint}`);
}

async function turnOn(repo: string, entry: RepoConfig, file: string | undefined, env: NodeJS.ProcessEnv): Promise<void> {
  const m = text();
  if (file === undefined && (await hasProveFile(entry.path, env))) {
    console.log(m.file(PROVE_CONFIG_FILE));
    return;
  }
  const config = file === undefined ? entry.prove?.config : parseProveConfig(fs.readFileSync(path.resolve(file), 'utf-8'));
  const prove: RepoProve = { on: true, ...(config ? { config } : {}) };
  const tried: RepoConfig = { ...entry, prove };
  const found = await provable(tried, env);
  if (found === null) throw new Error(m.nothingFound(repo, `prove on ${repo} ${CONFIG_FLAG} <file.json>`));
  console.log(m.running(repo));
  found.recipes.forEach((r) => console.log(`  ${r.cwd === '.' ? '' : `${r.cwd}: `}${[...r.prepare, r.suite].map((argv) => argv.join(' ')).join(' && ')}`));
  const stop = new AbortController();
  const onSignal = (): void => stop.abort(new Error(m.stopped));
  process.once('SIGINT', onSignal);
  try {
    const checked = await checkProof(tried, env, stop.signal, (r) => console.log(`  … ${r.tool || m.ownCommands}${r.cwd === '.' ? '' : ` (${r.cwd})`}`));
    setProve(repo, (current) => ({ ...current, prove: { ...prove, checked } }));
    console.log(outcome(checked));
    if (checked.detail) console.log(`  ${checked.detail.replaceAll('\n', '\n  ')}`);
    if (checked.failure) process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
  }
}

export async function proveCommand(args: string[]): Promise<void> {
  const m = text();
  const repos = loadStoredConfig()?.repos ?? {};
  if (Object.keys(repos).length === 0) throw new Error(m.noRepos);
  const env = scrubEnv(process.env);
  const [action, ...rest] = args;
  if (action === undefined) return list(repos, env);
  const at = rest.indexOf(CONFIG_FLAG);
  const file = at === -1 ? undefined : rest[at + 1];
  const names = rest.filter((_, i) => at === -1 || (i !== at && i !== at + 1));
  if (!Object.values<string>(ACTION).includes(action) || names.length > 1 || names[0]?.startsWith('-') || (at !== -1 && (file === undefined || action === ACTION.off))) throw new Error(m.usage);
  const repo = await repoOf(repos, names[0], env);
  if (action === ACTION.on) return turnOn(repo, repos[repo]!, file, env);
  setProve(repo, withoutProof);
  console.log(m.turnedOff(repo));
}
