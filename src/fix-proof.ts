// la prueba de un arreglo (t#972; el contrato, en el protocolo: fix-proof.ts): al cerrar un turno de edición, y ya con su
// informe entregado, el daemon pregunta si hay un test que medir y lo corre él, fuera del turno del agente: el test sobre el
// commit de partida y sobre el que dejó el agente, y la suite en los dos. manda los informes crudos; juzga el server.
// decisiones:
// - los comandos (PROVE_CONFIG_FILE) se leen del commit de PARTIDA, nunca del arreglo ni del server, y van sin shell.
// - dos worktrees limpios en <runnerHome>/proofs, fuera del repo (dentro, node resolvería los node_modules del checkout). en
//   el de partida solo cambia el fichero del test, que pone git (nunca sigue un symlink), tras correr allí la suite.
// - corre lo que correría la shell del agente y con su mismo env, así que solo donde esa shell es la de la máquina
//   (AgentDriver.hostShell) y con órdenes que ese run puede correr sin preguntar (proofAllowed).
// - una medida a la vez en toda la máquina: son dos suites enteras. otro turno de edición de la conversación, la parada del daemon o
//   MEASURE_TIMEOUT_MS la cortan: medir el commit de antes mientras el agente hace otro diría algo que ya no vale.
// - sin recibo no hay veredicto: lo que no se puede medir va al log y el arreglo queda «sin probar».
// - del tap solo salen los puntos (el detalle de cada fallo no hace falta y puede traer datos), leídos línea a línea: la
//   salida la escribe código del agente y una regex sobre ella podría parar el daemon. todo informe sale enmascarado.
// non-goals: limpiar lo que un test deje fuera de su worktree, o matar lo que saque de su grupo de procesos (el agente podría lo mismo).

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { proofsRoot } from './paths.js';
import { signalGroup } from './run-lease.js';
import { maskSecrets } from './secret-mask.js';
import {
  approvalCovers,
  PROVE_CONFIG_FILE,
  TEST_COMMAND_MAX_CHARS,
  TEST_RECEIPT_BODY_MAX_BYTES,
  TEST_REPORT_FORMAT,
  TEST_REPORT_MAX_CHARS,
  type AgentAutonomy,
  type RunProofReceipt,
  type RunProofRequest,
  type TestReportFormat,
} from './vendor/runner-protocol/index.js';
import { BASH_TOOL } from './claim.js';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 120_000;
const MEASURE_TIMEOUT_MS = 45 * 60_000;
// los hooks del repo no corren en los worktrees de la medida.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
// un `git replace` (refs que el agente puede crear) haría pasar otro commit por el de partida.
const REAL_OBJECTS = { GIT_NO_REPLACE_OBJECTS: '1' };
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);
const FILE_TOKEN = '{file}';
// el checkout del repo, para los comandos de prepare que lo necesiten.
const ROOT_ENV = 'PROVE_ROOT';
// lo que se espera a los pipes de un comando ya terminado: un proceso que dejó su grupo puede retenerlos para siempre.
const PIPE_GRACE_MS = 2_000;
const LINE_MAX_CHARS = 10_000;
const STDERR_TAIL_CHARS = 500;
const DIR_MODE = 0o700;

type Argv = readonly string[];

/** los comandos de la prueba de un repo (PROVE_CONFIG_FILE). */
export interface ProveConfig {
  format: TestReportFormat;
  // desde la raíz del repo.
  cwd: string;
  prepare: readonly Argv[];
  test: Argv;
  suite: Argv;
}

/** lo que hace falta para medir el arreglo de un turno. */
export interface ProofJob {
  // la conversación: un turno nuevo suyo corta la medida.
  key: string;
  tag: string;
  // el checkout del repo en la máquina.
  repo: string;
  env: NodeJS.ProcessEnv;
  // el commit que dejó el agente.
  fix: string;
  allowed(command: string): boolean;
  ask(): Promise<RunProofRequest | null>;
  send(receipt: RunProofReceipt): Promise<void>;
}

// lo que no se puede medir, con su motivo para el log.
class NotMeasurable extends Error {}

const isArgv = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === 'string') && v[0] !== '';
const inside = (p: string): boolean => p !== '' && !path.posix.isAbsolute(p) && path.posix.normalize(p) === p && p !== '..' && !p.startsWith('../');

/** valida el PROVE_CONFIG_FILE de un repo; lanza con el motivo. */
export function parseProveConfig(raw: string): ProveConfig {
  const v = JSON.parse(raw) as Partial<Record<keyof ProveConfig, unknown>> | null;
  const invalid = (what: string): Error => new NotMeasurable(`${PROVE_CONFIG_FILE}: ${what}`);
  if (typeof v !== 'object' || v === null) throw invalid('no es un objeto');
  const { format, cwd = '.', prepare = [], test, suite } = v;
  if (!Object.values(TEST_REPORT_FORMAT).includes(format as TestReportFormat)) throw invalid(`format: ${Object.values(TEST_REPORT_FORMAT).join(' | ')}`);
  if (typeof cwd !== 'string' || !inside(cwd)) throw invalid('cwd fuera del repo');
  if (!Array.isArray(prepare) || !prepare.every(isArgv)) throw invalid('prepare: una lista de comandos');
  if (!isArgv(test) || !test.some((a) => a.includes(FILE_TOKEN))) throw invalid(`test: un comando con ${FILE_TOKEN}`);
  if (!isArgv(suite)) throw invalid('suite: un comando');
  return { format: format as TestReportFormat, cwd, prepare, test, suite };
}

const BASH_RULE_RE = /^Bash\((.*)\)$/s;

// ¿casa una regla de deny con la orden? `*` = cualquier cosa; sin regex, que la orden viene del repo. de mejor esfuerzo, como el
// deny del agente: un script del repo puede envolver lo que sea, y sus comandos los escribió quien hizo el commit de partida.
function denies(rule: string, command: string): boolean {
  if (rule === BASH_TOOL) return true;
  const pattern = BASH_RULE_RE.exec(rule)?.[1];
  if (pattern === undefined) return false;
  const [head, ...rest] = pattern.replace(/:\*$/, '*').split('*') as [string, ...string[]];
  if (rest.length === 0) return command === head;
  const tail = rest.pop()!;
  if (!command.startsWith(head) || !command.endsWith(tail)) return false;
  const end = rest.reduce((from, part) => (from < 0 ? from : ((at) => (at < 0 ? at : at + part.length))(command.indexOf(part, from))), head.length);
  return end >= 0 && end <= command.length - tail.length;
}

/** ¿puede la medida correr esta orden sin preguntar? nunca lo que se le niega al agente. por nivel: sin él, con la shell
 *  concedida; manual, solo lo que la persona aprobó; auto y bypass, sí (nadie contesta cada orden, y estas las escribió quien
 *  hizo el commit de partida, no el agente); uno desconocido, no. */
export const proofAllowed = (autonomy: AgentAutonomy | null, tools: { allowed: readonly string[]; disallowed: readonly string[] }): ((command: string) => boolean) => {
  const approved = (command: string): boolean => tools.allowed.some((rule) => approvalCovers(rule, BASH_TOOL, { command }));
  const byLevel: Readonly<Record<AgentAutonomy, (command: string) => boolean>> = { manual: approved, auto: () => true, bypass: () => true };
  const granted = autonomy === null ? (): boolean => tools.allowed.includes(BASH_TOOL) : (byLevel[autonomy] ?? ((): boolean => false));
  return (command) => !tools.disallowed.some((rule) => denies(rule, command)) && granted(command);
};

const TAP_POINT_RE = /^\s*(?:not ok|ok)\b/;
const TAP_YAML_START_RE = /^(\s*)---\s*$/;
const TAP_YAML_END_RE = /^(\s*)\.\.\.\s*$/;

/** lo que se guarda de la salida de un ejecutor de tests, según llega: los puntos de un tap o el junit entero. */
export class ReportReader {
  private readonly kept: string[] = [];
  private chars = 0;
  private rest = '';
  // sangría del detalle yaml en curso.
  private yaml: string | null = null;

  constructor(private readonly format: TestReportFormat) {}

  push(chunk: string): void {
    if (this.format !== TEST_REPORT_FORMAT.tap) return this.keep(chunk);
    const lines = (this.rest + chunk).split('\n');
    // una línea sin fin no crece sin tope: un punto cabe de sobra en LINE_MAX_CHARS.
    this.rest = lines.pop()!.slice(0, LINE_MAX_CHARS);
    lines.forEach((l) => this.line(l));
  }

  text(): string {
    if (this.rest !== '') this.line(this.rest);
    this.rest = '';
    return maskSecrets(this.kept.join(''));
  }

  private line(raw: string): void {
    const line = raw.slice(0, LINE_MAX_CHARS);
    if (this.yaml !== null) {
      if (TAP_YAML_END_RE.exec(line)?.[1] === this.yaml) this.yaml = null;
      return;
    }
    const yaml = TAP_YAML_START_RE.exec(line);
    if (yaml) this.yaml = yaml[1]!;
    else if (TAP_POINT_RE.test(line)) this.keep(`${line}\n`);
  }

  private keep(text: string): void {
    this.chars += text.length;
    if (this.chars > TEST_REPORT_MAX_CHARS) throw new NotMeasurable(`el informe pasa de ${TEST_REPORT_MAX_CHARS} caracteres`);
    this.kept.push(text);
  }
}

const git = async (dir: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> =>
  (await execFileP('git', ['-C', dir, ...NO_HOOKS, ...args], { env: { ...env, ...REAL_OBJECTS }, timeout: GIT_TIMEOUT_MS, encoding: 'utf-8' })).stdout;

// corre un comando en su propio grupo y lo espera; al acabar mata lo que dejara en segundo plano.
function run(argv: Argv, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, onOut: (chunk: string) => void): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stderr = '';
    let failure: Error | null = null;
    const kill = (): void => signalGroup(child, 'SIGKILL');
    const fail = (err: Error): void => {
      failure ??= err;
      kill();
    };
    const onAbort = (): void => fail(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => {
      if (failure !== null) return;
      try {
        onOut(chunk);
      } catch (err) {
        fail(err as Error);
      }
    });
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (err) => {
      failure ??= new NotMeasurable(`no se pudo lanzar ${argv[0]}: ${err.message}`);
    });
    // lo que dejó en segundo plano retiene los pipes: sin él (o cerrándolos), `close` llega.
    let grace: NodeJS.Timeout | undefined;
    child.on('exit', () => {
      kill();
      grace = setTimeout(() => [child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), PIPE_GRACE_MS);
    });
    child.on('close', (code) => {
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
      if (failure !== null) reject(failure);
      else resolve({ code, stderr });
    });
  });
}

// el sha entero de un commit, buscado solo entre los objetos: una rama con el nombre del sha corto (la pudo crear el agente)
// ganaría en un rev-parse normal y colaría sus propios comandos. null si no está o si no es el único.
async function commitOf(repo: string, sha: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const ids = (await git(repo, ['rev-parse', `--disambiguate=${sha}`], env)).split('\n').filter(Boolean);
  const types = await Promise.all(ids.map(async (id) => ((await git(repo, ['cat-file', '-t', id], env)).trim() === 'commit' ? id : null)));
  const commits = types.filter((id) => id !== null);
  return commits.length === 1 ? commits[0]! : null;
}

// ¿es `file` un fichero normal del commit? un symlink o un submódulo no se copia.
async function assertTestFile(repo: string, commit: string, file: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!inside(file) || file.startsWith('-')) throw new NotMeasurable('la ruta del test no es una ruta del repo');
  const [mode] = (await git(repo, ['--literal-pathspecs', 'ls-tree', '--full-tree', commit, '--', file], env)).split(' ', 1);
  if (!REGULAR_FILE_MODES.has(mode!)) throw new NotMeasurable(`${file} no está en el commit del arreglo`);
}

const hashOf = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function removeProof(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  // i/o secuencial: los dos worktrees son del mismo repo.
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const tree = path.join(dir, name);
    await git(tree, ['worktree', 'remove', '--force', tree], env).catch((err: Error) => console.error(`[runner] worktree de prueba sin recoger: ${err.message}`));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** mide el arreglo (ver cabecera). lanza NotMeasurable si el repo o el commit no lo permiten. */
export async function measureFix(job: Pick<ProofJob, 'repo' | 'env' | 'fix' | 'allowed'>, asked: RunProofRequest, signal: AbortSignal): Promise<RunProofReceipt> {
  const { repo, env, fix } = job;
  const { file } = asked.test;
  const base = await commitOf(repo, asked.base, env);
  if (base === null) throw new NotMeasurable(`el commit de partida ${asked.base} no está en esta máquina`);
  if (base === fix) throw new NotMeasurable('el agente no dejó ningún commit');
  const raw = await git(repo, ['show', `${base}:${PROVE_CONFIG_FILE}`], env).catch(() => null);
  if (raw === null) throw new NotMeasurable(`el commit de partida no tiene ${PROVE_CONFIG_FILE}`);
  const config = parseProveConfig(raw);
  await assertTestFile(repo, fix, file, env);
  const relative = path.posix.relative(config.cwd, file);
  if (relative.startsWith('-')) throw new NotMeasurable('la ruta del test no es una ruta del repo');
  const fill = (argv: Argv): string[] => argv.map((a) => a.replaceAll(FILE_TOKEN, relative));
  const denied = [...config.prepare, config.test, config.suite].map((argv) => fill(argv).join(' ')).find((command) => !job.allowed(command));
  if (denied !== undefined) throw new NotMeasurable(`la conversación no deja correr «${denied}» sin preguntar`);

  const area = path.join(proofsRoot(), randomUUID());
  const runEnv = { ...env, [ROOT_ENV]: repo };
  const worktree = async (name: string, commit: string): Promise<string> => {
    const dir = path.join(area, name);
    await git(repo, ['worktree', 'add', '--quiet', '--detach', dir, commit], env);
    // i/o secuencial: cada paso cuenta con el anterior.
    for (const argv of config.prepare) {
      const { code, stderr } = await run(fill(argv), dir, runEnv, signal, () => {});
      if (code !== 0) throw new NotMeasurable(`prepare falló (${argv.join(' ')}): ${maskSecrets(stderr).trim()}`);
    }
    return dir;
  };
  const report = async (dir: string, argv: Argv): Promise<string> => {
    const reader = new ReportReader(config.format);
    await run(fill(argv), path.join(dir, config.cwd), runEnv, signal, (chunk) => reader.push(chunk));
    return reader.text();
  };
  fs.mkdirSync(area, { recursive: true, mode: DIR_MODE });
  try {
    const before = await worktree('before', base);
    const suiteBase = await report(before, config.suite);
    await git(before, ['--literal-pathspecs', 'checkout', '--quiet', fix, '--', file], env);
    const testBefore = await report(before, config.test);
    const after = await worktree('after', fix);
    const testHash = { before: hashOf(path.join(before, file)), after: hashOf(path.join(after, file)) };
    const receipt: RunProofReceipt = {
      base,
      fix,
      test: asked.test,
      testHash,
      command: config.test.join(' ').slice(0, TEST_COMMAND_MAX_CHARS),
      format: config.format,
      reports: { before: testBefore, after: await report(after, config.test), suite: await report(after, config.suite), suite_base: suiteBase },
    };
    if (Buffer.byteLength(JSON.stringify(receipt)) > TEST_RECEIPT_BODY_MAX_BYTES) throw new NotMeasurable('los informes no caben en un recibo');
    return receipt;
  } finally {
    await removeProof(area, env);
  }
}

/** la cola de medidas de la máquina (ver cabecera). */
export class FixProver {
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Map<string, AbortController>();
  private swept = false;

  /** ¿hay alguna medida en curso o esperando? */
  get busy(): boolean {
    return this.pending.size > 0;
  }

  /** encola la medida de un turno; nunca lanza. */
  queue(job: ProofJob): void {
    this.drop(job.key);
    const control = new AbortController();
    this.pending.set(job.key, control);
    this.tail = this.tail
      .then(() => this.measure(job, control.signal))
      .catch((err: Error) => {
        if (!control.signal.aborted) console.log(`${job.tag} arreglo sin medir: ${err.message}`);
      })
      .finally(() => {
        if (this.pending.get(job.key) === control) this.pending.delete(job.key);
      });
  }

  /** corta la medida de una conversación: empieza otro turno. */
  drop(key: string): void {
    this.pending.get(key)?.abort(new Error('la conversación siguió'));
  }

  /** corta todo y espera a que se recojan los worktrees. */
  async stop(): Promise<void> {
    this.pending.forEach((control) => control.abort(new Error('el daemon se detuvo')));
    await this.tail;
  }

  private async measure(job: ProofJob, stop: AbortSignal): Promise<void> {
    if (stop.aborted) return;
    const asked = await job.ask();
    if (asked === null) return;
    await this.sweep(job.env);
    const startedAt = Date.now();
    console.log(`${job.tag} midiendo el arreglo ${job.fix.slice(0, 7)}: ${asked.test.file}`);
    const receipt = await measureFix(job, asked, AbortSignal.any([stop, AbortSignal.timeout(MEASURE_TIMEOUT_MS)]));
    if (stop.aborted) return;
    await job.send(receipt);
    console.log(`${job.tag} arreglo medido en ${Math.round((Date.now() - startedAt) / 1000)}s`);
  }

  // lo que dejó un daemon que murió a media medida: solo hay una a la vez, así que antes de la primera sobra todo.
  private async sweep(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    for (const name of fs.existsSync(proofsRoot()) ? fs.readdirSync(proofsRoot()) : []) await removeProof(path.join(proofsRoot(), name), env);
  }
}
