// encender la prueba de arreglos de un repo en esta máquina (t#972): qué se reconoce, probarlo y lo que se anuncia a duckhunt.
// lo encienden la persona en la terminal (prove-cli.ts) o su clic en duckhunt (repo-commands.ts), nunca la máquina sola.
// decisiones:
// - probar = correr una vez los tests del commit actual, sin tocar nada, en un worktree limpio: es lo único que dice si el repo
//   se puede medir (dependencias, servicios, tiempo) antes de que haga falta. basta con que sirva una de sus recetas.
// - lo que no sirvió se queda como estaba y no mide: se vuelve a probar cuando la persona lo pida, nunca solo.
// - al server van el nombre de los ejecutores, los recuentos y, si no sirve, un código de fallo y la línea que lo explica: sin
//   secretos ni rutas de la máquina, para que la persona sepa qué falta sin ir a ella.

import os from 'node:os';
import type { ProofCheck, RepoConfig, RepoProve } from './config.js';
import { countReport, NotMeasurable, proofGit, ProofLab, type ProveConfig } from './proof-lab.js';
import { detectProof, proofId } from './proof-recipes.js';
import { gitMaybe } from './resources/repo/worktree.js';
import { maskSecrets } from './secret-mask.js';
import { PROVE_CONFIG_FILE, REPO_PROOF_DETAIL_MAX_CHARS, REPO_PROOF_FAILURE, REPO_PROOF_STATE, type RepoProofAnnounce } from './vendor/runner-protocol/index.js';

// una medida corre la suite dos veces y su tope son 45 minutos: la mitad, con lo que tarda en instalar.
const CHECK_TIMEOUT_MS = 20 * 60_000;
const TIMEOUT_ERROR = 'TimeoutError';
const ANSI_RE = /\u001b\[[\d;]*m/g;

type ToolConfig = ProveConfig & { tool: string };

/** lo que se puede encender en un repo: su id opaco y sus recetas. los comandos que puso la persona van antes que lo reconocido. */
export async function provable(repo: RepoConfig, env: NodeJS.ProcessEnv, root = repo.path): Promise<{ id: string; recipes: ToolConfig[] } | null> {
  const own = repo.prove?.config;
  return own ? { id: proofId([own]), recipes: [{ ...own, tool: '' }] } : detectProof(root, env);
}

/** ¿trae el commit actual del checkout sus propios comandos? */
export const hasProveFile = async (root: string, env: NodeJS.ProcessEnv): Promise<boolean> => (await gitMaybe(root, ['ls-tree', '--name-only', 'HEAD', '--', PROVE_CONFIG_FILE], env)) !== null;

// los comandos que puso la persona no tienen ejecutor que nombrar.
const toolsOf = (recipes: readonly { tool: string }[]): string[] => [...new Set(recipes.map((r) => r.tool).filter((tool) => tool !== ''))];

type Tried = Pick<ProofCheck, 'tests' | 'failed' | 'failure' | 'detail'>;

// el detalle de un fallo tal como puede salir de la máquina: su worktree de prueba y la carpeta de la persona no se nombran.
const plain = (detail: string, dir = ''): string =>
  maskSecrets((dir === '' ? detail : detail.replaceAll(`${dir}/`, '')).replaceAll(os.homedir(), '~').replace(ANSI_RE, '')).trim().slice(0, REPO_PROOF_DETAIL_MAX_CHARS);

async function tryRecipe(lab: ProofLab, dir: string, recipe: ToolConfig): Promise<Tried> {
  const why = (detail: string): string => plain([...lab.missing.map((name) => `git submodule ${name} not downloaded`), detail].filter(Boolean).join(' · '), dir);
  try {
    await lab.prepare(dir, recipe);
    const { text, error } = await lab.report(dir, recipe, recipe.suite);
    const { tests, failed, failing } = countReport(recipe.format, text);
    const failure = tests === 0 ? REPO_PROOF_FAILURE.noTests : failed * 2 > tests ? REPO_PROOF_FAILURE.failing : undefined;
    return { tests, failed, ...(failure ? { failure, detail: why(error || failing[0] || '') } : {}) };
  } catch (err) {
    if (!(err instanceof NotMeasurable)) throw err;
    return { tests: 0, failed: 0, failure: err.failure ?? REPO_PROOF_FAILURE.other, detail: why(err.message) };
  }
}

/** corre una vez los tests del commit actual y dice si sirven. lanza solo si `stop` lo corta. */
export async function checkProof(repo: RepoConfig, env: NodeJS.ProcessEnv, stop: AbortSignal, note: (recipe: { tool: string; cwd: string }) => void = () => {}, timeoutMs = CHECK_TIMEOUT_MS): Promise<ProofCheck> {
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const lab = new ProofLab(repo.path, env, AbortSignal.any([stop, deadline]));
  const done = (check: Omit<ProofCheck, 'at' | 'seconds'>): ProofCheck => ({ at: new Date().toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000), ...check });
  try {
    const dir = await lab.tree('check', (await proofGit(repo.path, ['rev-parse', 'HEAD'], env)).trim());
    const recipes = (await provable(repo, env, dir))?.recipes ?? [];
    const tried: { recipe: ToolConfig; got: Tried }[] = [];
    // i/o secuencial: son suites enteras y comparten worktree.
    for (const recipe of recipes) {
      note(recipe);
      tried.push({ recipe, got: await tryRecipe(lab, dir, recipe) });
    }
    const good = tried.filter((t) => t.got.failure === undefined);
    if (good.length === 0) return done({ tools: toolsOf(recipes), ...(tried[0]?.got ?? { tests: 0, failed: 0, failure: REPO_PROOF_FAILURE.noTests }) });
    const sum = (key: 'tests' | 'failed'): number => good.reduce((n, t) => n + t.got[key], 0);
    return done({ tools: toolsOf(good.map((t) => t.recipe)), tests: sum('tests'), failed: sum('failed') });
  } catch (err) {
    if (stop.aborted) throw err;
    if ((err as Error).name === TIMEOUT_ERROR) return done({ tools: [], tests: 0, failed: 0, failure: REPO_PROOF_FAILURE.slow });
    return done({ tools: [], tests: 0, failed: 0, failure: REPO_PROOF_FAILURE.other, detail: plain((err as Error).message) });
  } finally {
    await lab.close();
  }
}

/** lo que queda escrito mientras se prueba: si el proceso muere a medias, un fallo, nunca otra vuelta sola. */
export const interruptedCheck = (): ProofCheck => ({ at: new Date().toISOString(), tools: [], tests: 0, failed: 0, seconds: 0, failure: REPO_PROOF_FAILURE.other, detail: 'la prueba se cortó a medias' });

const announceOf = (repo: string, prove: RepoProve | undefined, found: { id: string; recipes: ToolConfig[] } | null, checking: boolean): RepoProofAnnounce => {
  const seen = { repo, id: found?.id ?? null, tools: toolsOf(found?.recipes ?? []) };
  if (!prove?.on) return { ...seen, state: REPO_PROOF_STATE.off };
  const { checked } = prove;
  if (checking || !checked) return { ...seen, state: REPO_PROOF_STATE.checking };
  if (checked.failure) return { ...seen, state: REPO_PROOF_STATE.failed, failure: checked.failure, ...(checked.detail ? { detail: plain(checked.detail) } : {}) };
  return { ...seen, tools: checked.tools, state: REPO_PROOF_STATE.ready, tests: checked.tests, failed: checked.failed, seconds: checked.seconds };
};

/** la prueba de arreglos de cada repo del mapa, para el claim; un repo ilegible sale sin nada reconocido. */
export const repoProofs = (repos: Readonly<Record<string, RepoConfig>>, checking: (repo: string) => boolean, env: NodeJS.ProcessEnv): Promise<RepoProofAnnounce[]> =>
  Promise.all(
    Object.entries(repos).map(async ([repo, cfg]) => {
      if (await hasProveFile(cfg.path, env)) return { repo, state: REPO_PROOF_STATE.file, id: null, tools: [] };
      return announceOf(repo, cfg.prove, await provable(cfg, env), checking(repo));
    }),
  );
