// la prueba de un arreglo (t#972; el contrato, en el protocolo: fix-proof.ts): al cerrar un turno de edición, y ya con su
// informe entregado, el daemon pregunta si hay un test que medir y lo corre él, fuera del turno del agente: el test sobre el
// commit de partida y sobre el que dejó el agente, y la suite en los dos. manda los informes crudos; juzga el server.
// decisiones:
// - los comandos se leen de PROVE_CONFIG_FILE en el commit de PARTIDA o, sin él, de lo que la persona encendió para ese repo en
//   su máquina (proof-setup.ts), nunca del arreglo ni del server, y van sin shell.
// - dos worktrees limpios (proof-lab.ts). en el de partida solo cambia el fichero del test, que pone git (nunca sigue un
//   symlink), tras correr allí la suite.
// - corre lo que correría la shell del agente y con su mismo env, así que solo donde esa shell es la de la máquina
//   (AgentDriver.hostShell) y con órdenes que ese run puede correr sin preguntar (proofAllowed).
// - una medida a la vez en toda la máquina: son dos suites enteras. otro turno de edición de la conversación, la parada del daemon o
//   MEASURE_TIMEOUT_MS la cortan: medir el commit de antes mientras el agente hace otro diría algo que ya no vale.
// - sin recibo no hay veredicto: lo que no se puede medir va al log y el arreglo queda «sin probar».

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BASH_TOOL } from './claim.js';
import type { RepoProve } from './config.js';
import { FILE_TOKEN, fillArgv, NotMeasurable, proofGit, ProofLab, sweepProofs, type Argv, type ProveConfig } from './proof-lab.js';
import { detectProof, recipeFor } from './proof-recipes.js';
import {
  approvalCovers,
  PROVE_CONFIG_FILE,
  TEST_COMMAND_MAX_CHARS,
  TEST_RECEIPT_BODY_MAX_BYTES,
  TEST_REPORT_FORMAT,
  type AgentAutonomy,
  type RunProofReceipt,
  type RunProofRequest,
  type TestReportFormat,
} from './vendor/runner-protocol/index.js';

const MEASURE_TIMEOUT_MS = 45 * 60_000;
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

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
  // lo que la persona encendió para este repo en la máquina, si algo.
  prove?: RepoProve;
  allowed(command: string, chosen?: boolean): boolean;
  ask(): Promise<RunProofRequest | null>;
  send(receipt: RunProofReceipt): Promise<void>;
}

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
 *  hizo el commit de partida, no el agente); uno desconocido, no. los comandos que la persona encendió para el repo (`chosen`)
 *  ya llevan su sí. */
export const proofAllowed = (autonomy: AgentAutonomy | null, tools: { allowed: readonly string[]; disallowed: readonly string[] }): ((command: string, chosen?: boolean) => boolean) => {
  const approved = (command: string): boolean => tools.allowed.some((rule) => approvalCovers(rule, BASH_TOOL, { command }));
  const byLevel: Readonly<Record<AgentAutonomy, (command: string) => boolean>> = { manual: approved, auto: () => true, bypass: () => true };
  const granted = autonomy === null ? (): boolean => tools.allowed.includes(BASH_TOOL) : (byLevel[autonomy] ?? ((): boolean => false));
  return (command, chosen = false) => !tools.disallowed.some((rule) => denies(rule, command)) && (chosen || granted(command));
};

// el sha entero de un commit, buscado solo entre los objetos: una rama con el nombre del sha corto (la pudo crear el agente)
// ganaría en un rev-parse normal y colaría sus propios comandos. null si no está o si no es el único.
async function commitOf(repo: string, sha: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const ids = (await proofGit(repo, ['rev-parse', `--disambiguate=${sha}`], env)).split('\n').filter(Boolean);
  const types = await Promise.all(ids.map(async (id) => ((await proofGit(repo, ['cat-file', '-t', id], env)).trim() === 'commit' ? id : null)));
  const commits = types.filter((id) => id !== null);
  return commits.length === 1 ? commits[0]! : null;
}

// ¿es `file` un fichero normal del commit? un symlink o un submódulo no se copia.
async function assertTestFile(repo: string, commit: string, file: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!inside(file) || file.startsWith('-')) throw new NotMeasurable('la ruta del test no es una ruta del repo');
  const [mode] = (await proofGit(repo, ['--literal-pathspecs', 'ls-tree', '--full-tree', commit, '--', file], env)).split(' ', 1);
  if (!REGULAR_FILE_MODES.has(mode!)) throw new NotMeasurable(`${file} no está en el commit del arreglo`);
}

const hashOf = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// de dónde salen los comandos de una medida: el fichero del commit de partida o, sin él, lo que la persona encendió en esta
// máquina (reconocido sobre ese mismo commit, ya en `tree`). `chosen` = lo eligió la persona para este repo.
async function commandsFor(job: Pick<ProofJob, 'repo' | 'env' | 'prove'>, base: string, file: string, tree: () => Promise<string>): Promise<{ config: ProveConfig; chosen: boolean }> {
  const raw = await proofGit(job.repo, ['show', `${base}:${PROVE_CONFIG_FILE}`], job.env).catch(() => null);
  if (raw !== null) return { config: parseProveConfig(raw), chosen: false };
  const { prove } = job;
  if (!prove?.on) throw new NotMeasurable('la prueba de arreglos está apagada en este repo (`duckhunt-runner prove on`)');
  if (prove.checked?.failure) throw new NotMeasurable(`los tests de este repo no sirvieron al encenderla (${prove.checked.failure}): vuelve a encenderla`);
  if (prove.config) return { config: parseProveConfig(JSON.stringify(prove.config)), chosen: true };
  const recipe = recipeFor((await detectProof(await tree(), job.env))?.recipes ?? [], file);
  if (recipe === null) throw new NotMeasurable(`no se reconoce cómo correr ${file} en el commit de partida`);
  return { config: recipe, chosen: true };
}

/** mide el arreglo (ver cabecera). lanza NotMeasurable si el repo o el commit no lo permiten. */
export async function measureFix(job: Pick<ProofJob, 'repo' | 'env' | 'fix' | 'allowed' | 'prove'>, asked: RunProofRequest, signal: AbortSignal): Promise<RunProofReceipt> {
  const { repo, env, fix } = job;
  const { file } = asked.test;
  const base = await commitOf(repo, asked.base, env);
  if (base === null) throw new NotMeasurable(`el commit de partida ${asked.base} no está en esta máquina`);
  if (base === fix) throw new NotMeasurable('el agente no dejó ningún commit');
  await assertTestFile(repo, fix, file, env);
  const lab = new ProofLab(repo, env, signal);
  try {
    let opened: Promise<string> | null = null;
    const start = (): Promise<string> => (opened ??= lab.tree('before', base));
    const { config, chosen } = await commandsFor(job, base, file, start);
    if (path.posix.relative(config.cwd, file).startsWith('-')) throw new NotMeasurable('la ruta del test no es una ruta del repo');
    const denied = [...config.prepare, config.test, config.suite].map((argv) => fillArgv(argv, config, file).join(' ')).find((command) => !job.allowed(command, chosen));
    if (denied !== undefined) throw new NotMeasurable(`la conversación no deja correr «${denied}» sin preguntar`);
    const report = async (dir: string, argv: Argv): Promise<string> => (await lab.report(dir, config, argv, file)).text;

    const before = await start();
    await lab.prepare(before, config, file, (command) => job.allowed(command, chosen));
    const suiteBase = await report(before, config.suite);
    await proofGit(before, ['--literal-pathspecs', 'checkout', '--quiet', fix, '--', file], env);
    const testBefore = await report(before, config.test);
    const after = await lab.tree('after', fix);
    await lab.prepare(after, config, file, (command) => job.allowed(command, chosen));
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
    await lab.close();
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
    this.enqueue(job.key, job.env, (signal) => this.measure(job, signal), (err) => console.log(`${job.tag} arreglo sin medir: ${err.message}`));
  }

  /** encola otro trabajo pesado de la máquina (probar los tests de un repo) tras lo que haya; nunca lanza. */
  enqueue(key: string, env: NodeJS.ProcessEnv, work: (signal: AbortSignal) => Promise<void>, failed: (err: Error) => void): void {
    this.drop(key);
    const control = new AbortController();
    this.pending.set(key, control);
    this.tail = this.tail
      .then(async () => {
        if (control.signal.aborted) return;
        await this.sweep(env);
        await work(control.signal);
      })
      .catch((err: Error) => {
        if (!control.signal.aborted) failed(err);
      })
      .finally(() => {
        if (this.pending.get(key) === control) this.pending.delete(key);
      });
  }

  /** ¿está ese trabajo en curso o esperando? */
  has(key: string): boolean {
    return this.pending.has(key);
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
    const asked = await job.ask();
    if (asked === null) return;
    const startedAt = Date.now();
    console.log(`${job.tag} midiendo el arreglo ${job.fix.slice(0, 7)}: ${asked.test.file}`);
    const receipt = await measureFix(job, asked, AbortSignal.any([stop, AbortSignal.timeout(MEASURE_TIMEOUT_MS)]));
    if (stop.aborted) return;
    await job.send(receipt);
    console.log(`${job.tag} arreglo medido en ${Math.round((Date.now() - startedAt) / 1000)}s`);
  }

  // lo que dejó un proceso que murió a media medida, una vez.
  private async sweep(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    await sweepProofs(env);
  }
}
