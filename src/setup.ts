// `duckhunt-runner setup` (t#660): el alta guiada en un comando. comprueba el kit de la máquina, le pone nombre, la
// conecta (navegador con vuelta automática o el code pegado, oauth.ts::connect), mapea los repos de una carpeta
// (repos.ts::planDiscover), propone las cuentas de los perfiles de la aws cli (aws-discover.ts) y la deja en marcha:
// como servicio de la sesión (service.ts) o en primer plano (lo arranca index.ts con la misma ruta que `start`).
// decisiones:
// - cada pregunta tiene su flag y su valor por defecto; `--yes` (o sin terminal) toma los valores por defecto sin
//   preguntar: provisionado y scripts. sin terminal y sin navegador, el code se lee del pipe como en `login`.
// - repetir `setup` es seguro: una máquina ya conectada a esa instancia se conserva salvo que se pida reconectar, lo
//   mapeado se queda (discover solo añade) y el servicio se reescribe con esta versión (actualizar = setup de nuevo).
// - un daemon ya en marcha fuera del servicio no se toca: adopta la credencial nueva solo (oauth.ts) y un servicio
//   encima no podría tomar su lock. se dice cómo pasarlo a servicio.
// - los requisitos no bloquean: sin claude code la máquina se vincula igual y el primer run lo dice; aquí se avisa.
// - (0.49.0) `setup <url> --as [id]` vincula otra plataforma (v0): requisitos, nombre y el `login <url> --as` de siempre
//   (platform-login.ts: discovery, dcr y pkce) y el servicio. sin repos ni aws: son de duckhunt, y una plataforma nueva
//   no ve nada hasta que se le expone. instalar el servicio lo reinicia y corta sus runs, cosa que `login --as` no hace
//   (el daemon en marcha la recoge solo): con el servicio ya en marcha se avisa.
// - lo que dice sale de messages.ts (inglés, o español con un locale `es`).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { applyAwsAccounts, listAwsProfiles, planAwsAccounts, resolveAwsProfiles, type AwsAccountPick } from './aws-discover.js';
import { interactiveAuth, NO_BROWSER_FLAG } from './browser-open.js';
import { detectClaude } from './claude.js';
import { loadConfigV2, loadStoredConfig, pairedPlatforms, saveConfig } from './config.js';
import { daemonLockHolder } from './daemon-lock.js';
import { ownedHere } from './machine.js';
import { messages } from './messages.js';
import { connect, looksLikeUrl, parseLoginArgs } from './oauth.js';
import { asIdOf, platformBaseOf, platformLogin, PLATFORM_LOGIN_FLAG } from './platform-login.js';
import { sameUrl } from './platforms/origin.js';
import { applyDiscover, planDiscover } from './repos.js';
import { installService, serviceLogsHint, serviceManager, serviceRunning, SERVICE_NAME } from './service.js';
import { askLine } from './terminal-prompt.js';
import { runnerVersion } from './version.js';

const execFileP = promisify(execFile);

export const SETUP_FLAG = {
  name: '--name',
  repos: '--repos',
  noRepos: '--no-repos',
  noAws: '--no-aws',
  service: '--service',
  noService: '--no-service',
  yes: '--yes',
  yesShort: '-y',
  as: PLATFORM_LOGIN_FLAG.as,
  trusted: PLATFORM_LOGIN_FLAG.trusted,
} as const;

/** el uso de `setup`, en el idioma del entorno. */
export function setupUsage(): string {
  const { usage, name } = messages().common;
  const tail = `[${SETUP_FLAG.service} | ${SETUP_FLAG.noService}] [${SETUP_FLAG.yes}] [${NO_BROWSER_FLAG}]`;
  return `${usage}: duckhunt-runner setup [base-url] [${SETUP_FLAG.name} ${name}] [${SETUP_FLAG.repos} <dir> | ${SETUP_FLAG.noRepos}] [${SETUP_FLAG.noAws}]
                            ${tail}
       duckhunt-runner setup <url> ${SETUP_FLAG.as} [id] [${SETUP_FLAG.name} ${name}] [${SETUP_FLAG.trusted}] ${tail}`;
}

// pasos del alta de duckhunt y del de otra plataforma (sin repos ni aws).
const STEPS = 5;
const PLATFORM_STEPS = 3;
// carpetas de checkouts habituales bajo el home, en orden: la primera que exista es la que se propone.
const CODE_DIRS = ['dev', 'code', 'src', 'projects', 'repos', 'git', 'workspace', 'Developer'];
// respuesta que salta el paso de repos.
const SKIP_ANSWER = '-';
const YES_RE = /^(s|si|sí|y|yes)$/i;
const NO_RE = /^(n|no)$/i;
// página de duckhunt con las máquinas de la persona.
const MACHINES_PATH = '/settings/agents/connections#machines';

/** la plataforma que da de alta `setup <url> --as [id]` (0.49.0). */
export interface SetupPlatform {
  // null = derivarlo del issuer, como `login --as`.
  id: string | null;
  trusted: boolean;
}

/** lo que se puede responder por flag (ver setupUsage). */
export interface SetupArgs {
  baseUrl: string;
  name?: string;
  // null = --no-repos.
  reposDir?: string | null;
  // false = --no-aws.
  aws?: boolean;
  service?: boolean;
  yes: boolean;
  // con --as: otra plataforma en vez de duckhunt.
  platform?: SetupPlatform;
}

function usageError(): never {
  throw new Error(setupUsage());
}

// lo leído de los argumentos antes de saber si es duckhunt u otra plataforma: `as` ausente = sin --as, null = sin id.
type ParsedSetup = Omit<SetupArgs, 'baseUrl' | 'platform'> & { positional: string[]; as?: string | null; trusted: boolean };

/** los argumentos de `setup`. lanza con el uso si algo no casa. `--no-browser` lo lee interactiveAuth. */
export function parseSetupArgs(rest: readonly string[]): SetupArgs {
  const parsed: ParsedSetup = { yes: false, positional: [], trusted: false };
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    const value = (): string => {
      const next = rest[++i];
      return next === undefined || next.startsWith('-') ? usageError() : next;
    };
    if (token === SETUP_FLAG.as) {
      const id = asIdOf(rest[i + 1]);
      if (id !== null) i++;
      parsed.as = id ?? parsed.as ?? null;
    } else if (token === SETUP_FLAG.trusted) parsed.trusted = true;
    else if (token === SETUP_FLAG.name) parsed.name = value();
    else if (token === SETUP_FLAG.repos) parsed.reposDir = value();
    else if (token === SETUP_FLAG.noRepos) parsed.reposDir = null;
    else if (token === SETUP_FLAG.noAws) parsed.aws = false;
    else if (token === SETUP_FLAG.service) parsed.service = true;
    else if (token === SETUP_FLAG.noService) parsed.service = false;
    else if (token === SETUP_FLAG.yes || token === SETUP_FLAG.yesShort) parsed.yes = true;
    else if (token === NO_BROWSER_FLAG) continue;
    else if (token.startsWith('-')) usageError();
    else parsed.positional.push(token);
  }
  if (parsed.positional.length > 2) usageError();
  if (parsed.as !== undefined) return platformSetupArgs(parsed, parsed.as);
  if (parsed.trusted) usageError();
  // los posicionales, como los de `login`: la instancia si parece una url y, si no, el nombre.
  const { baseUrl, label } = parseLoginArgs(parsed.positional);
  const name = parsed.name ?? label;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    yes: parsed.yes,
    ...(name ? { name } : {}),
    ...(parsed.reposDir !== undefined ? { reposDir: parsed.reposDir } : {}),
    ...(parsed.aws === false ? { aws: false } : {}),
    ...(parsed.service !== undefined ? { service: parsed.service } : {}),
  };
}

// `setup <url> [nombre] --as [id]`: la url es obligatoria (nunca la de duckhunt por defecto) y no hay repos que mapear.
function platformSetupArgs(parsed: ParsedSetup, id: string | null): SetupArgs {
  const [url, label] = parsed.positional;
  if (url === undefined || !looksLikeUrl(url) || typeof parsed.reposDir === 'string') usageError();
  const name = parsed.name ?? label;
  return {
    baseUrl: platformBaseOf(url),
    yes: parsed.yes,
    ...(name ? { name } : {}),
    ...(parsed.service !== undefined ? { service: parsed.service } : {}),
    platform: { id, trusted: parsed.trusted },
  };
}

const home = os.homedir();
const tildify = (p: string): string => (p === home || p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p);
const untildify = (p: string): string => (p === '~' || p.startsWith(`~${path.sep}`) || p.startsWith('~/') ? path.join(home, p.slice(1)) : p);
// el nombre corto de la máquina (sin el dominio).
const shortHost = (): string => os.hostname().split('.')[0] || os.hostname();

/** carpeta de checkouts que se propone: la primera de CODE_DIRS que existe bajo el home, o el home. */
export function defaultCodeDir(exists: (p: string) => boolean = (p) => fs.existsSync(p)): string {
  return CODE_DIRS.map((d) => path.join(home, d)).find(exists) ?? home;
}

// preguntas con su valor por defecto; sin terminal o con --yes, el valor por defecto sin preguntar.
class Prompter {
  constructor(private readonly interactive: boolean) {}

  async text(question: string, fallback: string): Promise<string> {
    if (!this.interactive) return fallback;
    return (await askLine(`${question} [${fallback}]: `)).trim() || fallback;
  }

  async confirm(question: string, fallback: boolean): Promise<boolean> {
    if (!this.interactive) return fallback;
    for (;;) {
      const answer = (await askLine(`${question} [${messages().setup.confirmHint(fallback)}]: `)).trim();
      if (!answer) return fallback;
      if (YES_RE.test(answer)) return true;
      if (NO_RE.test(answer)) return false;
    }
  }
}

const step = (n: number, total: number, title: string): void => console.log(`\n[${n}/${total}] ${title}`);
const ok = (text: string): void => console.log(`  ✓ ${text}`);
const warn = (text: string): void => console.log(`  ! ${text}`);

// versión de una herramienta de la máquina (su primera línea), o null si no está.
async function toolVersion(cmd: string, args: string[]): Promise<string | null> {
  try {
    return (await execFileP(cmd, args, { encoding: 'utf-8' })).stdout.trim().split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

// paso 1: lo que los runs necesitan en esta máquina. avisa, no bloquea.
async function checkKit(total: number): Promise<void> {
  const m = messages().setup;
  step(1, total, m.stepKit);
  ok(`node ${process.versions.node}`);
  const claude = await detectClaude();
  if (claude.version) ok(`claude code ${claude.version}`);
  else warn(m.noClaude);
  const git = await toolVersion('git', ['--version']);
  if (git) ok(git);
  else warn(m.noGit);
}

// paso 2: nombre y credencial. una máquina ya conectada a esa instancia se conserva salvo que se pida reconectar.
async function connectStep(args: SetupArgs, prompt: Prompter, rawArgs: readonly string[]): Promise<string> {
  const m = messages().setup;
  step(2, STEPS, m.stepConnect(args.baseUrl));
  const cfg = loadStoredConfig();
  const current = cfg?.label ?? shortHost();
  const connected = Boolean(cfg?.clientId && cfg.refreshToken && cfg.baseUrl === args.baseUrl && ownedHere(cfg));
  if (connected) {
    ok(m.alreadyConnected(current));
    if (!(await prompt.confirm(m.reconnect, false))) return keepName(args, cfg?.label, current);
  }
  const name = args.name ?? (await prompt.text(m.machineName, current));
  await connect(args.baseUrl, name, interactiveAuth(rawArgs));
  ok(m.connectedAs(name));
  return name;
}

// lo ya vinculado se queda; solo cambia el nombre de la máquina si se pasó otro.
function keepName(args: SetupArgs, label: string | undefined, current: string): string {
  if (args.name && args.name !== label) {
    saveConfig(() => ({ label: args.name }));
    ok(messages().setup.renamed(args.name));
  }
  return args.name ?? current;
}

// paso 2 de otra plataforma (0.49.0): el nombre de la máquina (con él la enseña la plataforma al aprobarla, así que se
// guarda antes) y su `login <url> --as`. una ya vinculada a esa url se conserva salvo que se pida reconectar.
async function pairStep(args: SetupArgs, platform: SetupPlatform, prompt: Prompter, rawArgs: readonly string[]): Promise<{ name: string; platform: string }> {
  const m = messages().setup;
  step(2, PLATFORM_STEPS, m.stepConnect(args.baseUrl));
  const cfg = loadStoredConfig();
  const current = cfg?.label ?? shortHost();
  const v2 = loadConfigV2();
  const paired = (v2 ? pairedPlatforms(v2) : []).find(([id, p]) => (platform.id === null || id === platform.id) && sameUrl(p.credential!.baseUrl, args.baseUrl));
  if (paired) {
    const [id, p] = paired;
    ok(m.alreadyPaired(id, current));
    if (!(await prompt.confirm(m.reconnect, false))) return { name: keepName(args, cfg?.label, current), platform: p.name ?? id };
  }
  const name = args.name ?? (await prompt.text(m.machineName, current));
  if (name !== cfg?.label) saveConfig(() => ({ label: name }));
  const id = await platformLogin({ baseUrl: args.baseUrl, id: platform.id ?? paired?.[0] ?? null, trusted: platform.trusted }, undefined, interactiveAuth(rawArgs));
  ok(m.connectedAs(name));
  return { name, platform: loadConfigV2()?.platforms[id]?.name ?? id };
}

// paso 3: mapear los checkouts de una carpeta (solo añade: lo mapeado se queda).
async function reposStep(args: SetupArgs, prompt: Prompter): Promise<void> {
  const m = messages().setup;
  step(3, STEPS, m.stepRepos);
  const mapped = Object.keys(loadStoredConfig()?.repos ?? {}).length;
  if (mapped > 0) ok(m.reposMapped(mapped));
  if (args.reposDir === null) {
    console.log(m.reposLater);
    return;
  }
  const answer = args.reposDir ?? (await prompt.text(m.reposAsk(SKIP_ANSWER), tildify(defaultCodeDir())));
  if (answer === SKIP_ANSWER) {
    console.log(m.reposLater);
    return;
  }
  const dir = path.resolve(untildify(answer));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    warn(m.notADir(tildify(dir)));
    return;
  }
  const plan = await planDiscover(dir, loadStoredConfig() ?? { repos: {} });
  plan.lines.forEach((line) => console.log(line));
  if (plan.fresh.length === 0) {
    if (plan.checkouts > 0) ok(m.nothingNew);
    return;
  }
  if (await prompt.confirm(m.mapRepos(plan.fresh.length), true)) {
    applyDiscover(plan.fresh);
    ok(m.reposDone(plan.fresh.length));
    console.log(`  ${m.proveHint}`);
  }
}

// paso 4: proponer las cuentas de los perfiles de la aws cli que aún no están mapeadas. una cuenta con varios perfiles
// pregunta cuál (sin terminal, se salta).
async function awsStep(args: SetupArgs, prompt: Prompter, interactive: boolean): Promise<void> {
  const m = messages().setup;
  step(4, STEPS, m.stepAws);
  const later = m.awsLater;
  if (args.aws === false) {
    console.log(m.skipped(later));
    return;
  }
  const profiles = await listAwsProfiles();
  if (profiles === null) {
    console.log(m.noAwsCli);
    return;
  }
  if (profiles.length === 0) {
    console.log(m.noProfiles(later));
    return;
  }
  console.log(m.checkingProfiles(profiles.length));
  const plan = planAwsAccounts(await resolveAwsProfiles(profiles), loadStoredConfig()?.aws ?? {});
  plan.lines.forEach((line) => console.log(line));
  if (plan.fresh.length === 0) {
    ok(m.nothingNew);
    return;
  }
  // una cuenta con varios perfiles: elige la persona (el número, o «-» para no mapearla); sin terminal se dice cómo.
  const picks: AwsAccountPick[] = [];
  for (const candidate of plan.fresh) {
    if (candidate.profiles.length === 1) {
      picks.push({ account: candidate.account, profile: candidate.profiles[0]! });
      continue;
    }
    if (!interactive) {
      console.log(m.accountSkipped(candidate.account));
      continue;
    }
    const options = candidate.profiles.map((p, i) => `${i + 1} ${p.profile}`).join(', ');
    const answer = await prompt.text(m.whichProfile(candidate.account, options, SKIP_ANSWER), '1');
    const chosen = candidate.profiles[Number.parseInt(answer, 10) - 1];
    if (chosen) picks.push({ account: candidate.account, profile: chosen });
  }
  if (picks.length === 0) return;
  if (await prompt.confirm(m.mapAccounts(picks.length), true)) {
    applyAwsAccounts(picks);
    ok(m.awsDone(picks.length));
  }
}

// último paso: dejarlo en marcha. true = arrancarlo ahora en primer plano. al vincular otra plataforma con el servicio
// en marcha, avisa de que reinstalarlo corta sus runs (ver cabecera).
async function runStep(args: SetupArgs, prompt: Prompter, total: number): Promise<boolean> {
  const m = messages().setup;
  step(total, total, m.stepRun);
  const manager = serviceManager();
  const holder = daemonLockHolder();
  if (holder && !serviceRunning(manager)) {
    ok(m.daemonRunning(holder.pid));
    if (manager) console.log(m.toService);
    return false;
  }
  if (manager) {
    const how = manager === 'systemd' ? 'systemd --user' : 'launchd';
    if (args.platform && serviceRunning(manager)) warn(m.restartNote);
    if (args.service ?? (await prompt.confirm(m.serviceAsk(how), true))) {
      const { file } = installService(manager);
      ok(m.serviceUp(SERVICE_NAME, tildify(file)));
      console.log(m.logs(serviceLogsHint(manager)));
      if (manager === 'systemd') console.log(m.linger(os.userInfo().username));
      console.log(m.removeHint);
      return false;
    }
    console.log(m.foregroundHint);
  } else if (args.service) {
    warn(m.noManager);
  }
  return true;
}

/** `setup` (ver cabecera). devuelve si index.ts debe arrancar el daemon en primer plano. */
export async function setupCommand(rest: readonly string[]): Promise<{ foreground: boolean }> {
  const m = messages().setup;
  const args = parseSetupArgs(rest);
  const interactive = !args.yes && Boolean(process.stdin.isTTY);
  const prompt = new Prompter(interactive);
  const version = runnerVersion() ?? '';
  if (args.platform) {
    console.log(m.introPlatform(version, args.baseUrl));
    await checkKit(PLATFORM_STEPS);
    const paired = await pairStep(args, args.platform, prompt, rest);
    const foreground = await runStep(args, prompt, PLATFORM_STEPS);
    console.log(m.donePlatform(paired.name, paired.platform, args.baseUrl));
    if (foreground) console.log(m.foreground);
    return { foreground };
  }
  console.log(m.intro(version));
  await checkKit(STEPS);
  const name = await connectStep(args, prompt, rest);
  await reposStep(args, prompt);
  await awsStep(args, prompt, interactive);
  const foreground = await runStep(args, prompt, STEPS);
  console.log(m.done(name, `${args.baseUrl}${MACHINES_PATH}`));
  if (foreground) console.log(m.foreground);
  return { foreground };
}
