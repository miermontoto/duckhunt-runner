// si el cambio de un run entró en el tronco de un repo cuyas fusiones no llegan a duckhunt (el contrato, en el protocolo:
// local-trunk.ts): el daemon pregunta qué runs mirar, los busca en su checkout y contesta con hashes, fechas y el tronco.
// decisiones:
// - solo lee, y sin red: ni fetch, ni objetos perezosos de un clon parcial. cada git va con sus argumentos fijos y sin shell, con
//   los hooks, el fsmonitor, el diff externo y la verificación de firmas apagados, y con un plazo. un commit que llega del server
//   se usa solo si es un hash en hexadecimal.
// - el commit que se busca es el que dice el server o el HEAD del worktree conv-<id> de la conversación, si sigue ahí. sin
//   fusionar y hecho en uno de los turnos del run: una fusión trae también lo de otros.
// - un tronco es una rama local o de origin con nombre de tronco, tal como está en el clon. si llegó a varios, cuenta el primero.
// - rebasado o aplastado se reconoce por patch-id, lo mismo que compara `git cherry`, que no dice ni qué commit lo lleva ni
//   cuándo: los suyos uno a uno, o toda la rama en uno. solo entre lo que llegó al tronco después y toca sus ficheros.
// - una vuelta cada LOCAL_TRUNK_REFRESH_MS, un run tras otro. sin estado: el server vuelve a preguntar lo que aún vigila.
// - un repo que no se puede mirar es una respuesta («missing», «failed»), nunca un fallo del daemon.

import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { worktreesDir } from './paths.js';
import { REPO_KEY_RE } from './repo-key.js';
import { CONVERSATION_WORKTREE_PREFIX, isWorktreeRoot } from './resources/repo/worktree.js';
import {
  GIT_OBJECT_ID_RE,
  isTrunkBranch,
  LOCAL_TRUNK_BATCH_MAX,
  LOCAL_TRUNK_MATCH,
  LOCAL_TRUNK_RESULT,
  LOCAL_TRUNK_TURNS_MAX,
  type LocalTrunkAnswer,
  type LocalTrunkMatch,
  type LocalTrunkQuestion,
} from './vendor/runner-protocol/index.js';

const execFileP = promisify(execFile);

export const LOCAL_TRUNK_REFRESH_MS = 60 * 60_000;
// tandas por vuelta: lo que quede, en la siguiente.
const BATCHES_PER_ROUND = 10;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
// con más ficheros no se acota el historial por ruta: no caben como argumentos.
const PATHS_MAX = 300;
const SECOND_MS = 1000;
const START_RE = /^[0-9a-f]{7,64}$/;
const REVERTS_RE = /This reverts commit ([0-9a-f]{7,64})/g;
const REVERTS_TEXT = 'This reverts commit ';
const TRUNK_REF_RE = /^refs\/(?:heads|remotes\/origin)\/(.+)$/;
const NUL = '\0';

const SAFE_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];
const SAFE_ENV = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' };
const PATCH = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--submodule=short', '--full-index', '--src-prefix=a/', '--dst-prefix=b/'];

type Turns = LocalTrunkQuestion['turns'];
interface Trunk {
  branch: string;
  tip: string;
}
type Landing = NonNullable<LocalTrunkAnswer['landing']>;

/** git en solo lectura sobre un clon (ver cabecera). */
export class TrunkClone {
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly dir: string,
    env: NodeJS.ProcessEnv,
    private readonly timeoutMs = GIT_TIMEOUT_MS,
  ) {
    this.env = { ...env, ...SAFE_ENV };
  }

  private get options() {
    return { env: this.env, timeout: this.timeoutMs, killSignal: 'SIGKILL', maxBuffer: GIT_MAX_BUFFER, encoding: 'utf-8' } as const;
  }

  private args(args: readonly string[]): string[] {
    return ['-C', this.dir, ...SAFE_CONFIG, ...args];
  }

  private async git(...args: string[]): Promise<string> {
    return (await execFileP('git', this.args(args), this.options)).stdout;
  }

  // un código de salida es una respuesta; un plazo vencido, no.
  private async holds(...args: string[]): Promise<boolean> {
    return this.git(...args).then(
      () => true,
      (err: Error & { killed?: boolean }) => {
        if (err.killed) throw err;
        return false;
      },
    );
  }

  has(commit: string): Promise<boolean> {
    return this.holds('cat-file', '-e', `${commit}^{commit}`);
  }

  /** cuándo se hizo un commit (ms) y de cuáles sale. */
  async commit(sha: string): Promise<{ at: number; parents: string[] }> {
    const [at, ...parents] = (await this.git('log', '--no-walk', '--format=%ct %P', sha, '--')).trim().split(' ');
    return { at: Number(at) * SECOND_MS, parents: parents.filter(Boolean) };
  }

  /** los troncos del clon, locales y de origin, sin repetir los que están en el mismo commit. */
  async trunks(): Promise<Trunk[]> {
    const refs = (await this.git('for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes/origin')).split('\n').flatMap((line) => {
      const [tip, ref] = line.split(' ') as [string, string?];
      const branch = TRUNK_REF_RE.exec(ref ?? '')?.[1] ?? null;
      return isTrunkBranch(branch) ? [{ branch: branch!, tip }] : [];
    });
    return [...new Map(refs.map((t) => [`${t.branch} ${t.tip}`, t])).values()];
  }

  contains(tip: string, commit: string): Promise<boolean> {
    return this.holds('merge-base', '--is-ancestor', commit, tip);
  }

  async base(tip: string, commit: string): Promise<string | null> {
    return (await this.holds('merge-base', tip, commit)) ? (await this.git('merge-base', tip, commit)).trim() : null;
  }

  async commits(...range: string[]): Promise<string[]> {
    return (await this.git('rev-list', '--no-merges', ...range, '--')).split('\n').filter(Boolean);
  }

  /** los de un rango, sin fusiones, hechos en esos turnos. */
  async made(turns: Turns, ...range: string[]): Promise<string[]> {
    const lines = (await this.git('log', '--no-merges', '--format=%H %ct', ...range, '--')).split('\n').filter(Boolean);
    return lines.flatMap((line) => {
      const [sha, at] = line.split(' ') as [string, string];
      return within(turns, Number(at) * SECOND_MS) ? [sha] : [];
    });
  }

  /** el commit con el que `commit` llegó a la línea principal del tronco: él mismo o la fusión que lo trajo. */
  async arrival(tip: string, commit: string): Promise<string> {
    const list = async (flag: string): Promise<string[]> => (await this.git('rev-list', flag, `${commit}..${tip}`, '--')).split('\n').filter(Boolean);
    const after = new Set(await list('--ancestry-path'));
    const first = (await list('--first-parent')).filter((sha) => after.has(sha)).at(-1);
    return first === undefined || (await this.commit(first)).parents[0] === commit ? commit : first;
  }

  async files(from: string, to: string): Promise<string[]> {
    return (await this.git('diff', '--name-only', '-z', '--no-ext-diff', '--no-renames', from, to, '--')).split(NUL).filter(Boolean);
  }

  /** patch-id → commit de lo que saca `args`; uno sin diff no sale. */
  private async patchIds(args: readonly string[]): Promise<Map<string, string>> {
    const source = spawn('git', this.args(args), { env: this.env, stdio: ['ignore', 'pipe', 'ignore'], timeout: this.timeoutMs, killSignal: 'SIGKILL' });
    const closed = new Promise<void>((resolve, reject) => {
      source.once('error', reject);
      source.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} no acabó bien`))));
    });
    const ids = execFileP('git', this.args(['patch-id', '--stable']), this.options);
    const [{ stdout }] = await Promise.all([ids, pipeline(source.stdout, ids.child.stdin!), closed]).catch((err: Error) => {
      source.kill('SIGKILL');
      ids.child.kill('SIGKILL');
      throw err;
    });
    return new Map(stdout.split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]));
  }

  /** los de los commits de un rango, sin fusiones; con `files`, solo los que tocan alguno (y su diff entero). */
  patches(range: readonly string[], files: readonly string[] = []): Promise<Map<string, string>> {
    const paths = files.length <= PATHS_MAX ? files : [];
    return this.patchIds(['--literal-pathspecs', 'log', '-p', '--no-merges', '--format=commit %H', ...PATCH, '--full-diff', ...range, '--', ...paths]);
  }

  /** el de todo un rango junto. */
  async patch(from: string, to: string): Promise<string | null> {
    return [...(await this.patchIds(['diff', ...PATCH, from, to, '--'])).keys()][0] ?? null;
  }

  /** el primer commit de `range` cuyo mensaje dice revertir uno de `hashes`. */
  async revert(range: string, hashes: readonly string[]): Promise<LocalTrunkAnswer['reverted'] | null> {
    const log = await this.git('log', '--fixed-strings', `--grep=${REVERTS_TEXT}`, '--format=%H %ct%n%B%x00', range, '--');
    const found = log.split(NUL).flatMap((entry) => {
      const [head, ...body] = entry.trimStart().split('\n');
      const [commit, at] = (head ?? '').split(' ') as [string, string?];
      const names = [...body.join('\n').matchAll(REVERTS_RE)].some(([, sha]) => hashes.some((h) => h.startsWith(sha!)));
      return names && at !== undefined ? [{ commit, at: Number(at) * SECOND_MS }] : [];
    });
    return found.reduce<(typeof found)[number] | null>((first, r) => (first === null || r.at < first.at ? r : first), null);
  }
}

const within = (turns: Turns, at: number): boolean => turns.some((t) => at >= Math.floor(t.from / SECOND_MS) * SECOND_MS && at <= t.to);

const landingIn = async (clone: TrunkClone, { branch, tip }: Trunk, commit: string, match: LocalTrunkMatch): Promise<Landing> => {
  const arrived = await clone.arrival(tip, commit);
  return { match, commit: arrived, branch, at: (await clone.commit(arrived)).at };
};

// en un tronco que no contiene el commit: los suyos uno a uno, o toda la rama en uno.
async function rewritten(clone: TrunkClone, trunk: Trunk, head: string, since: readonly string[]): Promise<{ landing: Landing; as: string[] } | null> {
  const base = await clone.base(trunk.tip, head);
  if (base === null) return null;
  const files = await clone.files(base, head);
  if (files.length === 0) return null;
  const arrived = await clone.patches([`${base}..${trunk.tip}`], files);
  if (arrived.size === 0) return null;
  const own = [...(await clone.patches([head, `^${trunk.tip}`, ...since])).keys()];
  const as = own.flatMap((id) => arrived.get(id) ?? []);
  if (own.length > 0 && as.length === own.length) {
    // i/o secuencial: entró cuando llegó el último.
    const landings: Landing[] = [];
    for (const commit of as) landings.push(await landingIn(clone, trunk, commit, LOCAL_TRUNK_MATCH.rebased));
    return { landing: landings.reduce((a, b) => (b.at > a.at ? b : a)), as };
  }
  const squashed = arrived.get((await clone.patch(base, head)) ?? '');
  return squashed === undefined ? null : { landing: await landingIn(clone, trunk, squashed, LOCAL_TRUNK_MATCH.squashed), as: [squashed] };
}

/** contesta una pregunta sobre el clon `dir`; `worktreeHead` = el HEAD del worktree de la conversación. nunca lanza. */
export async function answerLocalTrunk(asked: LocalTrunkQuestion, dir: string | null, env: NodeJS.ProcessEnv, worktreeHead: () => Promise<string | null>, timeoutMs?: number): Promise<LocalTrunkAnswer> {
  const { runId, repo, changedAt, start, turns } = asked;
  const say = (result: LocalTrunkAnswer['result'], rest: Partial<LocalTrunkAnswer> = {}): LocalTrunkAnswer => ({ runId, repo, changedAt, result, ...rest });
  if (dir === null) return say(LOCAL_TRUNK_RESULT.missing);
  try {
    const clone = new TrunkClone(dir, env, timeoutMs);
    const head = asked.head ?? (await worktreeHead());
    if (head === null || !GIT_OBJECT_ID_RE.test(head)) return say(LOCAL_TRUNK_RESULT.missing);
    if (start !== null && head.startsWith(start)) return say(LOCAL_TRUNK_RESULT.uncommitted);
    if (!(await clone.has(head))) return say(LOCAL_TRUNK_RESULT.missing);
    const { at: madeAt, parents } = await clone.commit(head);
    if (parents.length > 1 || !within(turns, madeAt)) return say(LOCAL_TRUNK_RESULT.foreign);
    const trunks = await clone.trunks();
    if (trunks.length === 0) return say(LOCAL_TRUNK_RESULT.missing);
    const since = start !== null && (await clone.has(start)) ? [`^${start}`] : [];

    const found: Array<{ trunk: Trunk; landing: Landing; as: string[] }> = [];
    // i/o secuencial: un git cada vez.
    for (const trunk of trunks) if (await clone.contains(trunk.tip, head)) found.push({ trunk, landing: await landingIn(clone, trunk, head, LOCAL_TRUNK_MATCH.ancestor), as: [] });
    if (found.length === 0) {
      for (const trunk of trunks) {
        const other = await rewritten(clone, trunk, head, since);
        if (other) found.push({ trunk, ...other });
      }
    }
    if (found.length === 0) return say(LOCAL_TRUNK_RESULT.notLanded);
    const { trunk, landing, as } = found.reduce((a, b) => (b.landing.at < a.landing.at ? b : a));
    // sin saber de dónde partió, los suyos no se distinguen de los de antes: solo el último.
    const own = since.length > 0 ? await clone.made(turns, head, ...since) : [];
    const reverted = await clone.revert(`${landing.commit}..${trunk.tip}`, [head, landing.commit, ...as, ...own]);
    return say(LOCAL_TRUNK_RESULT.landed, { head, madeAt, landing, ...(reverted ? { reverted } : {}) });
  } catch (err) {
    console.error(`[runner] run ${runId}: no se pudo mirar su tronco: ${(err as Error).message.split('\n')[0]}`);
    return say(LOCAL_TRUNK_RESULT.failed);
  }
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isTurn = (v: unknown): v is Turns[number] => typeof v === 'object' && v !== null && isTime((v as Turns[number]).from) && isTime((v as Turns[number]).to);

/** las preguntas del server que tienen su forma; las demás se ignoran. */
export function parseLocalTrunkQuestions(body: unknown): LocalTrunkQuestion[] {
  const runs = (body as { runs?: unknown } | null)?.runs;
  return (Array.isArray(runs) ? runs : []).slice(0, LOCAL_TRUNK_BATCH_MAX).filter((q: Partial<LocalTrunkQuestion> | null): q is LocalTrunkQuestion =>
    Number.isSafeInteger(q?.runId) && q!.runId! > 0 &&
    typeof q!.repo === 'string' && REPO_KEY_RE.test(q!.repo) &&
    isTime(q!.changedAt) &&
    (q!.start === null || (typeof q!.start === 'string' && START_RE.test(q!.start))) &&
    (q!.head === null || (typeof q!.head === 'string' && GIT_OBJECT_ID_RE.test(q!.head))) &&
    Array.isArray(q!.turns) && q!.turns.length <= LOCAL_TRUNK_TURNS_MAX && q!.turns.every(isTurn));
}

/** lo que hace falta de la plataforma y de la máquina para una vuelta. */
export interface LocalTrunkSource {
  ask(): Promise<LocalTrunkQuestion[]>;
  send(answers: LocalTrunkAnswer[]): Promise<void>;
  // el checkout de un repo del mapa; null = no lo tiene.
  checkout(repo: string): string | null;
  alive(): boolean;
}

/** las vueltas de una plataforma, una a la vez. */
export class LocalTrunkWatch {
  private roundAt = -Infinity;
  private running = false;

  constructor(
    private readonly platform: string,
    private readonly source: LocalTrunkSource,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** una vuelta si toca; nunca lanza. */
  async round(now = Date.now()): Promise<void> {
    if (this.running || now - this.roundAt < LOCAL_TRUNK_REFRESH_MS) return;
    this.running = true;
    this.roundAt = now;
    try {
      const answers: LocalTrunkAnswer[] = [];
      // i/o secuencial: una tanda tras otra, un run tras otro.
      for (let batch = 0; batch < BATCHES_PER_ROUND; batch++) {
        const asked = await this.source.ask();
        if (asked.length === 0) break;
        const batchAnswers: LocalTrunkAnswer[] = [];
        for (const q of asked) {
          if (!this.source.alive()) return;
          batchAnswers.push(await this.answer(q));
        }
        await this.source.send(batchAnswers);
        answers.push(...batchAnswers);
      }
      const landed = answers.filter((a) => a.result === LOCAL_TRUNK_RESULT.landed).length;
      if (answers.length > 0) console.log(`[runner] fusiones locales: ${landed} de ${answers.length} runs mirados están en su tronco`);
    } catch (err) {
      console.error(`[runner] fusiones locales sin mirar: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private answer(asked: LocalTrunkQuestion): Promise<LocalTrunkAnswer> {
    const dir = this.source.checkout(asked.repo);
    return answerLocalTrunk(asked, dir, this.env, async () => {
      const tree = path.join(worktreesDir(dir!, this.platform), `${CONVERSATION_WORKTREE_PREFIX}${asked.runId}`);
      if (!(await isWorktreeRoot(tree, this.env).catch(() => false))) return null;
      return (await execFileP('git', ['-C', tree, ...SAFE_CONFIG, 'rev-parse', '--verify', 'HEAD'], { env: { ...this.env, ...SAFE_ENV }, timeout: GIT_TIMEOUT_MS, encoding: 'utf-8' })).stdout.trim();
    });
  }
}
