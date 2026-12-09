// `duckhunt-runner status`: si hay un daemon en marcha (daemon-lock.ts), qué kit tiene esta máquina
// (claude, credencial detectada, aws cli, las capacidades que anunciaría el daemon) y qué hay mapeado
// (repos con sus avisos de salud, cuentas aws). diagnóstico local, sin tocar el server: lo que duckhunt
// dice de esta máquina (nombre, pausa, qué acepta, tope de slots, por qué no recibe trabajo y los
// worktrees que el gc conservó) es lo del último claim del daemon (server-state.ts), con su edad (t#465
// P12). también avisa de los flags de repo deprecados (worktree: false, dangerouslySkipPermissions) que
// ya no aplica nada.
// `status --platforms` (t#495, M6.6): cada plataforma de la config con su protocolo, credencial, estado local, lo
// último que dijo su server, su cuota (slots y la del día, de su auditoría), su techo, lo que ve de la máquina con
// su salud y el resumen de su auditoría de las últimas 24 h. tampoco toca ningún server; `status` sin el flag sigue
// siendo, byte a byte, el de siempre.
// (t#440 P6) también kernel.yama.ptrace_scope (ptrace-scope.ts), la precondición de host de `token_isolation`.
// (t#440 P7b) y el codex del PATH con su última `backends verify codex` guardada (sin medir nada).
// (0.49.0) lo que dice sale de messages.ts. una máquina solo de otras plataformas (sin duckhunt) enseña cada
// plataforma vinculada con lo que dijo su server en vez del bloque de duckhunt, sin lo que solo es de duckhunt
// (machine id, actualizar, mapa); con duckhunt, `status` dice lo de siempre. `status --platforms` no lista una duckhunt que nunca
// se vinculó.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { concurrency, configPath, deprecatedRepoFlags, loadConfigV2, loadStoredConfig, pairedPlatforms, REPO_FLAGS_DEPRECATED, type StoredConfig } from './config.js';
import { AUDIT_EVENT, DAY_MS, dayUsage, readAudit } from './audit.js';
import { PLATFORM_FACTORIES } from './platforms/factories.js';
import { PROTOCOL } from './platforms/platform.js';
import { EXPOSE_ALL, PLATFORM_DEFAULT_SLOTS, type PlatformConfig } from './platforms/types.js';
import { LEGACY_RESOURCE_KEYS } from './config-legacy.js';
import type { RepoFinding } from './resources/repo/health.js';
import { RESOURCE_TYPE } from './resources/types.js';
import { attachmentsRoot, LEGACY_PLATFORM_ID, scratchDir } from './paths.js';
import { daemonLockHolder } from './daemon-lock.js';
import { detectClaude } from './claude.js';
import { canBypassPermissions } from './claim.js';
import { announcedCapabilities } from './announced-capabilities.js';
import { describeFinding, repoFindings, scanRepos } from './resources/repo/health.js';
import { scrubEnv } from './scrub-env.js';
import { ownedHere } from './machine.js';
import { CLAIM_OUTCOME, readServerState, type ServerState } from './server-state.js';
import { runnerVersion } from './version.js';
import { ptraceScope } from './ptrace-scope.js';
import { codexVerifyStatus } from './backends/codex/verify/codex-verify.js';
import { messages } from './messages.js';
import { PLATFORM_LOGIN_FLAG } from './platform-login.js';

// el `login` que vuelve a vincular una plataforma: el de siempre para duckhunt.
const LEGACY_LOGIN = 'duckhunt-runner login';
const loginHint = (platform: string): string => (platform === LEGACY_PLATFORM_ID ? LEGACY_LOGIN : `${LEGACY_LOGIN} <url> ${PLATFORM_LOGIN_FLAG.as} ${platform}`);

// motivo legible del estado que dijo el server de la plataforma `platform`.
function stateText(state: string, platform: string): string {
  const m = messages().status;
  const texts: Readonly<Record<string, string>> = {
    [CLAIM_OUTCOME.claimed]: m.claimed,
    [CLAIM_OUTCOME.unpaired]: m.unpaired(platform, loginHint(platform)),
    paused: m.paused(platform),
    full: m.full,
    upgrade_required: m.upgradeRequired,
    updating: m.updating(platform),
  };
  return texts[state] ?? state;
}

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
};

/** líneas de lo que el server de la plataforma `platform` (duckhunt por defecto) dijo de esta máquina en el último
 *  claim (para `status`). */
export function describeServerState(state: ServerState | null, clientId: string | undefined, now = Date.now(), platform: string = LEGACY_PLATFORM_ID): string[] {
  const m = messages().status;
  if (!state) return [m.noData(platform)];
  const stale = clientId !== undefined && state.clientId !== clientId ? m.stale : '';
  const r = state.runner;
  const lines = [
    m.said(platform, ago(now - state.at), stale),
    r ? m.machine(r.id, r.name, r.paused, r.accepts, r.maxSlots, r.update?.version ?? null) : platform === LEGACY_PLATFORM_ID ? m.noMachineBlock : m.noMachineBlockPlatform,
    m.state(state.state === null ? m.gettingWork : stateText(state.state, platform)),
  ];
  const kept = state.kept ?? [];
  return [...lines, ...(kept.length === 0 ? [] : [m.kept(kept.length), ...kept.map((k) => m.keptRun(k.runId, k.dirtyFiles, k.unpushedCommits))])];
}

const execFileP = promisify(execFile);

// credencial que usará claude en esta máquina. ANTHROPIC_API_KEY en el env shadowea el login
// de suscripción (footgun documentado en el contrato 42): se avisa explícitamente.
async function credentialSummary(): Promise<string> {
  const m = messages().status;
  if (process.env.ANTHROPIC_API_KEY) return m.apiKey;
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return m.oauthToken;
  try {
    const out = (await execFileP('claude', ['auth', 'status'], { encoding: 'utf-8' })).stdout.trim();
    // claude >= 2.1 responde json; antes era una línea de texto plano y nos quedábamos con ella.
    // quedarse con la primera línea del json imprimía un `{` pelado.
    if (out.startsWith('{')) {
      const j = JSON.parse(out) as { loggedIn?: boolean; authMethod?: string; apiProvider?: string };
      if (j.loggedIn === false) return m.noClaudeCredential;
      // el email que trae el json NO se imprime a propósito: este comando es lo que se pega en
      // un informe de problemas.
      return m.claudeLogin([j.authMethod, j.apiProvider].filter(Boolean).join(' · '));
    }
    if (out) return out.split('\n')[0]!;
  } catch {
    // sin el subcomando (claude viejo) o con un json que no parsea: se infiere del fichero de
    // credenciales, que es el fallback de toda la vida.
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  return fs.existsSync(path.join(configDir, '.credentials.json')) ? m.claudeLocalCredentials : m.noClaudeCredential;
}

// flag de la vista por plataformas.
const PLATFORMS_FLAG = '--platforms';
const USD_DECIMALS = 2;
// el ancho de las etiquetas de `status`, con las que se alinea cada valor.
const LABEL_WIDTH = 11;
const line = (label: string, value: string): void => console.log(`${label.padEnd(LABEL_WIDTH)} ${value}`);

// el estado local de una plataforma visto desde fuera del daemon: la config, lo último que guardó de su server y
// su auditoría del día.
function localState(id: string, p: PlatformConfig, credentialId: string | undefined, now: number): string {
  const m = messages().status;
  const legacy = id === LEGACY_PLATFORM_ID;
  const protocol = p.protocol ?? (legacy ? PROTOCOL.duckhunt42 : undefined);
  if (protocol === undefined || !Object.hasOwn(PLATFORM_FACTORIES, protocol)) return m.unsupported(protocol);
  if (!credentialId) return m.noCredentialLogin;
  if (!legacy && protocol === PROTOCOL.duckhunt42 && !p.trusted) return m.untrusted;
  const said = readServerState(id);
  if (said?.state === CLAIM_OUTCOME.unpaired && said.clientId === credentialId) return m.rejected;
  if (p.paused) return m.pausedConfig;
  const used = dayUsage(id, now);
  const over = (p.runsPerDay !== undefined && used.runs >= p.runsPerDay) || (p.budgetUsdPerDay !== undefined && used.costUsd >= p.budgetUsdPerDay);
  return over ? m.overQuota : m.active;
}

// lo que ve una plataforma de un tipo de recurso: todo (con cuántas claves hay) o su lista.
const exposedKeys = (p: PlatformConfig, type: string, mapped: readonly string[]): string[] => {
  const keys = Object.hasOwn(p.expose, type) ? p.expose[type] : undefined;
  return keys === undefined ? [] : keys === EXPOSE_ALL ? [...mapped] : mapped.filter((k) => keys.includes(k));
};

/** las líneas de `status --platforms` (ver cabecera). `findings`, la salud de los repos mapeados. */
export function platformsStatus(cfg: StoredConfig, findings: readonly RepoFinding[], now = Date.now()): string[] {
  const m = messages().status;
  const v2 = loadConfigV2();
  if (!v2) return [m.noPlatformsConfig];
  const slots = concurrency(cfg.defaults, legacyMaxSlots(cfg));
  const day = readAudit(now - DAY_MS);
  // duckhunt sale si alguna vez se vinculó (su url se queda tras un `logout`); en una máquina solo de otras, no.
  const listed = Object.entries(v2.platforms).filter(([id]) => id !== LEGACY_PLATFORM_ID || cfg.baseUrl !== undefined);
  return listed.flatMap(([id, p]) => {
    const legacy = id === LEGACY_PLATFORM_ID;
    const credentialId = legacy ? cfg.clientId : p.credential?.clientId;
    const baseUrl = legacy ? cfg.baseUrl : p.credential?.baseUrl;
    const quota = Math.min(p.slots ?? (legacy ? slots : PLATFORM_DEFAULT_SLOTS), slots);
    const used = dayUsage(id, now);
    const limits = [
      m.segments(used.runs, p.runsPerDay),
      p.budgetUsdPerDay !== undefined ? `${used.costUsd.toFixed(USD_DECIMALS)}/${p.budgetUsdPerDay} usd` : `${used.costUsd.toFixed(USD_DECIMALS)} usd`,
    ];
    const c = p.ceiling;
    const access = Object.entries(c.access).map(([type, a]) => `${type}:${a}`).join(' ') || m.none;
    const exposed = Object.entries(LEGACY_RESOURCE_KEYS).map(([type, field]) => {
      const keys = exposedKeys(p, type, Object.keys(cfg[field]));
      return `${type} ${p.expose[type] === EXPOSE_ALL ? `* (${keys.length})` : keys.length === 0 ? m.nothing : keys.join(', ')}`;
    });
    const repos = exposedKeys(p, RESOURCE_TYPE.repo, Object.keys(cfg.repos));
    const health = findings.filter((f) => f.issue.repo !== null && repos.includes(f.issue.repo));
    const mine = day.filter((r) => r.platform === id);
    const failed = mine.filter((r) => r.event === AUDIT_EVENT.closed && r.outcome.status === 'failed').length;
    const rejected = mine.filter((r) => r.event === AUDIT_EVENT.rejected).length;
    const cost = mine.reduce((sum, r) => sum + (r.event === AUDIT_EVENT.closed ? (r.costUsd ?? 0) : 0), 0);
    // lo que dijo su server, con el nombre de la plataforma.
    const said = credentialId ? describeServerState(readServerState(id), credentialId, now, id).map((text) => `  ${text}`) : [];
    return [
      m.header(id, p.name, p.protocol ?? PROTOCOL.duckhunt42, baseUrl, Boolean(credentialId), Boolean(p.trusted)),
      m.state(localState(id, p, credentialId, now)),
      ...said,
      m.quota(quota, slots, limits.join(' · ')),
      m.ceiling(c.shell, c.fsWrite, c.memory, c.web, c.vcsPush, access),
      m.exposed(exposed.join(' · ')),
      ...(health.length === 0 ? [] : [m.warningsCount(health.length), ...health.map((f) => `    ⚠ ${describeFinding(f)}`)]),
      m.day(mine.filter((r) => r.event === AUDIT_EVENT.claimed).length, failed, rejected, cost.toFixed(USD_DECIMALS)),
    ];
  });
}

// el tope de slots que fijó duckhunt en su último claim; solo con su credencial (sin ella no manda en el pool).
const legacyMaxSlots = (cfg: StoredConfig): number | null => (cfg.clientId ? (readServerState(LEGACY_PLATFORM_ID)?.runner?.maxSlots ?? null) : null);

// el bloque de duckhunt de `status`, el de siempre.
function legacyStatus(cfg: StoredConfig): void {
  const m = messages().status;
  const l = m.label;
  line(l.server, cfg.baseUrl ?? m.notLoggedIn);
  line(l.runner, `${cfg.label ?? os.hostname()} (${cfg.clientId ? m.client(cfg.clientId) : m.noLegacyCredential})`);
  line(l.machine, `${cfg.machineId ?? m.noMachineId}${cfg.machineId && !ownedHere(cfg) ? m.otherHost(cfg.machineHost) : ''}`);
  if (cfg.clientId) describeServerState(readServerState(LEGACY_PLATFORM_ID), cfg.clientId).forEach((said) => console.log(said));
  line(l.model, m.model(m.modelDuckhunt, modelFallback(cfg)));
  const fixed = legacyMaxSlots(cfg);
  line(l.slots, m.slotsLine(concurrency(cfg.defaults, fixed), fixed !== null));
  line(l.update, m.update(cfg.defaults.remoteUpdate === false));
  line(l.map, m.map(cfg.defaults.remoteRepoEdits === false));
}

// una máquina solo de otras plataformas: cada una con lo que dijo su server, sin lo que solo es de duckhunt (su
// machine id, el pool que fija, sus actualizaciones y su mapa).
function platformsOnlyStatus(cfg: StoredConfig, paired: readonly [string, PlatformConfig][]): void {
  const m = messages().status;
  const l = m.label;
  line(l.runner, cfg.label ?? os.hostname());
  paired.forEach(([id, p]) => {
    line(l.platform, m.platformLine(id, p.name, p.credential!.baseUrl, p.credential!.clientId));
    describeServerState(readServerState(id), p.credential!.clientId, Date.now(), id).forEach((said) => console.log(said));
  });
  line(l.model, m.model(m.modelPlatform, modelFallback(cfg)));
  line(l.slots, m.slotsLine(concurrency(cfg.defaults, null), false));
}

const modelFallback = (cfg: StoredConfig): string => (cfg.defaults.model ? `${cfg.defaults.model} (defaults.model)` : messages().status.cliDefault);

export async function statusCommand(args: string[] = []): Promise<void> {
  const m = messages().status;
  const l = m.label;
  if (args.includes(PLATFORMS_FLAG)) {
    const cfg = loadStoredConfig();
    if (!cfg) {
      console.log(m.noConfig(configPath()));
      return;
    }
    platformsStatus(cfg, repoFindings(await scanRepos(cfg.repos, scrubEnv(process.env)))).forEach((said) => console.log(said));
    return;
  }
  line(l.daemon, `duckhunt-runner ${runnerVersion() ?? '?'} (config ${configPath()})`);
  const running = daemonLockHolder();
  line(l.running, running ? m.runningSince(running.pid, running.startedAt, running.config) : 'no');
  const cfg = loadStoredConfig();
  const v2 = cfg ? loadConfigV2() : null;
  // sin duckhunt (nunca vinculada) y con otra plataforma vinculada, la vista de esa máquina (ver cabecera).
  const paired = cfg?.baseUrl === undefined && v2 ? pairedPlatforms(v2) : [];
  const legacy = paired.length === 0;
  if (!cfg) console.log(m.noConfig(configPath()));
  else if (legacy) legacyStatus(cfg);
  else platformsOnlyStatus(cfg, paired);
  const claude = await detectClaude();
  line(l.claude, claude.version ?? m.claudeMissing);
  if (claude.version) {
    line(l.credential, await credentialSummary());
    line(l.flags, [...claude.supported].join(' ') || m.noOptionalFlags);
  }
  const aws = await execFileP('aws', ['--version'], { encoding: 'utf-8' })
    .then((r) => (r.stdout || r.stderr).trim().split('\n')[0]!)
    .catch(() => null);
  line(l.aws, aws ?? m.awsMissing);
  line(l.ptrace, `kernel.yama.ptrace_scope ${ptraceScope()}`);
  line(l.codex, await codexVerifyStatus());
  // las que anunciaría el daemon con este kit (model solo si el cli lista --model, effort solo si lista --effort).
  if (claude.version) {
    line(l.capabilities, announcedCapabilities({ hasAws: aws !== null, supported: claude.supported, claudeVersion: claude.version, bypassPermissions: canBypassPermissions(), remoteRepoEdits: cfg?.defaults.remoteRepoEdits, toolsetRender: cfg?.defaults.toolsetRender }).join(' '));
  }
  // las de duckhunt o, en una máquina solo de otras plataformas, las de cada una.
  const homes = legacy ? [LEGACY_PLATFORM_ID] : paired.map(([id]) => id);
  line(l.scratch, homes.map(scratchDir).join(', '));
  // los adjuntos que bajan las conversaciones (t#680): una carpeta por conversación, sin crearla.
  line(l.attachments, homes.map((id) => m.attachmentsDir(attachmentsRoot(id))).join(', '));
  if (!cfg) return;
  const repos = Object.entries(cfg.repos);
  line(l.repos, repos.length === 0 ? m.noRepos : '');
  repos.forEach(([k, r]) => {
    const flags = deprecatedRepoFlags(r);
    console.log(`  ${k} → ${r.path}${flags.length > 0 ? ` (${flags.join(', ')}: ${REPO_FLAGS_DEPRECATED})` : ''}`);
  });
  const findings = repoFindings(await scanRepos(cfg.repos, scrubEnv(process.env)));
  line(l.warnings, m.warnings(findings.length, legacy));
  findings.forEach((f) => console.log(`  ⚠ ${describeFinding(f)}`));
  const accounts = Object.entries(cfg.aws);
  line(l.accounts, accounts.length === 0 ? m.noAccounts : '');
  accounts.forEach(([k, a]) => console.log(m.account(k, a.profile, a.region)));
}
