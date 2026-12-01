// subcomandos `duckhunt-runner repos ...`: gestionan el mapa repo→checkout local de la config sin
// editar json a mano. el mapa es local A PROPÓSITO (el server nunca ve paths, contrato 42); al
// server solo viajan las KEYS via el claim (presencia, sin paths). `list` y `add` enseñan la salud
// de cada repo (resources/repo/health.ts). `discover` mapea una key con varios checkouts distintos al que se llama
// como su slug o, si no, al del commit más reciente, y lo dice: el chequeo de salud lo anuncia como duplicate con sus
// candidatos y la carpeta se cambia desde duckhunt (repo-commands.ts). antes el último pisaba al primero en silencio
// (una copia aparcada le ganaba al repo por orden alfabético) y luego no se mapeaba y pedía `repos add` en la máquina.
// --no-worktree y --dangerously-skip-permissions están deprecados (0.11.0, se retiran en una versión
// posterior): ningún duckhunt actual manda trabajo que los aplique; `add` y `list` lo dicen.

import fs from 'node:fs';
import path from 'node:path';
import { configPath, deprecatedRepoFlags, loadStoredConfig, REPO_FLAGS_DEPRECATED, saveConfig, type RepoConfig, type StoredConfig } from './config.js';
import { REPO_KEY_RE, sameRepoKey } from './repo-key.js';
import { describeFinding, inspectCheckouts, repoFindings, scanRepos, type CheckoutState } from './resources/repo/health.js';
import { gitMaybe } from './resources/repo/worktree.js';
import { scrubEnv } from './scrub-env.js';

const USAGE = `uso:
  duckhunt-runner repos list
  duckhunt-runner repos add <workspace/slug> <path> [--dangerously-skip-permissions] [--no-worktree]
  duckhunt-runner repos remove <workspace/slug>
  duckhunt-runner repos discover [dir] [--dry-run]   escanea checkouts git y los mapea por su remote
`;

// ficheros de settings de claude code que un run headless en ese repo cargará (hooks incluidos).
const CLAUDE_SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];

// aviso informativo: un hook Stop del repo se ejecuta al terminar cada run (p.ej. un rebuild de
// docker). el usuario asume sus hooks (decisión del contrato 42), pero conviene que lo sepa.
function warnStopHooks(repoPath: string): void {
  CLAUDE_SETTINGS_FILES.forEach((rel) => {
    const file = path.join(repoPath, rel);
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { hooks?: { Stop?: unknown[] } };
      if (Array.isArray(parsed.hooks?.Stop) && parsed.hooks.Stop.length > 0) {
        console.warn(`aviso: ${rel} define hooks Stop — se ejecutarán al terminar cada run en este repo`);
      }
    } catch {
      // settings ilegibles: no es asunto del daemon.
    }
  });
}

// checkout principal de un grupo del mismo repo: el que guarda el .git común (no un worktree enlazado).
const mainCheckout = (group: CheckoutState[]): CheckoutState =>
  group.find((s) => s.commonDir !== null && path.dirname(s.commonDir) === s.real) ?? group[0]!;

// entre varios checkouts del mismo repo: el que se llama como su slug (una copia aparcada lleva otro nombre) y, si
// ninguno, el del commit más reciente. nunca el orden alfabético.
async function preferredCheckout(key: string, repos: CheckoutState[], env: NodeJS.ProcessEnv): Promise<CheckoutState> {
  const slug = key.slice(key.lastIndexOf('/') + 1).toLowerCase();
  const named = repos.find((s) => path.basename(s.dir).toLowerCase() === slug);
  if (named) return named;
  const stamps = await Promise.all(repos.map(async (s) => Number(await gitMaybe(s.dir, ['log', '-1', '--format=%ct'], env)) || 0));
  return repos[stamps.indexOf(Math.max(...stamps))]!;
}

/** un repo que `discover` mapearía: su key y su checkout. */
export interface DiscoveredRepo {
  key: string;
  dir: string;
}

/** lo que `discover` haría en `base` (el dir y sus hijos directos) sobre los repos ya mapeados: lo nuevo, una línea
 *  por repo visto (`+` nuevo, `=` ya mapeado, `~` varios checkouts: mapea uno y la carpeta se cambia desde duckhunt)
 *  y cuántos repos vio. sin checkouts git con origin, una sola línea que lo dice. lo usan `repos discover` y el paso
 *  de repos de `setup`. */
export async function planDiscover(base: string, cfg: Pick<StoredConfig, 'repos'>): Promise<{ fresh: DiscoveredRepo[]; lines: string[]; checkouts: number }> {
  // candidatos: el propio dir + sus hijos directos (los checkouts suelen vivir planos
  // bajo ~/dev; profundidad 1 evita recorrer node_modules y árboles enormes).
  const candidates = [
    base,
    ...fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(base, e.name)),
  ].filter((dir) => fs.existsSync(path.join(dir, '.git')));

  // agrupados por key: los worktrees enlazados de un repo comparten git-common-dir y son UN checkout.
  const env = scrubEnv(process.env);
  const groups = (await inspectCheckouts(candidates, env))
    .filter((s) => s.root && s.key !== null)
    .reduce((acc, s) => acc.set(s.key!.toLowerCase(), [...(acc.get(s.key!.toLowerCase()) ?? []), s]), new Map<string, CheckoutState[]>());
  if (groups.size === 0) return { fresh: [], lines: [`sin checkouts git con remote origin bajo ${base}`], checkouts: 0 };

  const seen = await Promise.all([...groups.values()].map(async (group): Promise<{ line: string; fresh: DiscoveredRepo | null }> => {
    const key = group[0]!.key!;
    // un checkout por repo distinto: el principal de cada git-common-dir, nunca uno de sus worktrees enlazados.
    const byCommon = group.reduce((acc, s) => acc.set(s.commonDir ?? s.real, [...(acc.get(s.commonDir ?? s.real) ?? []), s]), new Map<string, CheckoutState[]>());
    const repos = [...byCommon.values()].map(mainCheckout);
    const mapped = Object.keys(cfg.repos).find((k) => sameRepoKey(k, key));
    if (mapped) {
      const mappedPath = cfg.repos[mapped]!.path;
      const mappedReal = fs.existsSync(mappedPath) ? fs.realpathSync(mappedPath) : path.resolve(mappedPath);
      const mappedCommon = group.find((s) => s.real === mappedReal)?.commonDir ?? null;
      const others = repos.filter((s) => s.real !== mappedReal && (mappedCommon === null || s.commonDir !== mappedCommon)).map((s) => s.dir);
      return { line: `  = ${mapped} ya mapeado (${mappedPath})${others.length ? `; también en ${others.join(', ')}` : ''}`, fresh: null };
    }
    // varios checkouts distintos del mismo repo: se mapea uno y la persona lo cambia en duckhunt (o aquí).
    if (repos.length > 1) {
      const pick = await preferredCheckout(key, repos, env);
      const others = repos.filter((s) => s !== pick).map((s) => s.dir);
      return {
        line: `  ~ ${key} → ${pick.dir} (también en ${others.join(', ')}: cambia la carpeta en duckhunt, en los repos mapeados de esta máquina, o con \`repos add ${key} <path>\`)`,
        fresh: { key, dir: pick.dir },
      };
    }
    const [pick] = repos;
    return { line: `  + ${key} → ${pick!.dir}`, fresh: { key, dir: pick!.dir } };
  }));
  return { fresh: seen.flatMap((s) => (s.fresh ? [s.fresh] : [])), lines: seen.map((s) => s.line), checkouts: groups.size };
}

/** mapea lo que encontró `planDiscover` (sobre la config del momento, sin pisar lo demás). */
export function applyDiscover(fresh: readonly DiscoveredRepo[]): void {
  // los flags sensibles (skip-permissions, no-worktree) NUNCA se autodescubren:
  // son opt-in explícito por repo via `repos add` o editando la config.
  saveConfig((current) => ({ repos: { ...current.repos, ...Object.fromEntries(fresh.map(({ key, dir }) => [key, { path: dir }])) } }));
}

export async function reposCommand(args: string[]): Promise<void> {
  // sin credencial también (tras `logout` los mapas se quedan): solo se leen y escriben los mapas.
  const cfg = loadStoredConfig();
  if (!cfg) {
    console.error('sin config: ejecuta `duckhunt-runner login <base-url>` primero');
    process.exitCode = 1;
    return;
  }
  const [sub, ...rest] = args;

  if (sub === 'list') {
    const entries = Object.entries(cfg.repos);
    if (entries.length === 0) {
      console.log('sin repos mapeados. añade con `duckhunt-runner repos add <workspace/slug> <path>` o `repos discover <dir>`');
      return;
    }
    const findings = repoFindings(await scanRepos(cfg.repos, scrubEnv(process.env)));
    entries.forEach(([repo, rc]) => {
      const flags = [
        ...(rc.dangerouslySkipPermissions ? ['skip-permissions'] : []),
        ...(rc.worktree === false ? ['sin worktree'] : []),
      ];
      console.log(`  ${repo} → ${rc.path}${flags.length ? `  (${flags.join(', ')}: ${REPO_FLAGS_DEPRECATED})` : ''}`);
      findings.filter((f) => f.issue.repo === repo).forEach((f) => console.log(`      ⚠ ${describeFinding(f, false)}`));
    });
    findings.filter((f) => f.issue.repo === null).forEach((f) => console.log(`  ⚠ ${describeFinding(f)}`));
    return;
  }

  if (sub === 'add') {
    const positional = rest.filter((a) => !a.startsWith('--'));
    const [repo, repoPath] = positional;
    if (!repo || !repoPath) {
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    if (!REPO_KEY_RE.test(repo)) {
      console.error(`repo inválido: "${repo}" (formato workspace/slug, como aparece en las branches del target)`);
      process.exitCode = 1;
      return;
    }
    const abs = path.resolve(repoPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      console.error(`path no existe o no es un directorio: ${abs}`);
      process.exitCode = 1;
      return;
    }
    warnStopHooks(abs);
    const entry: RepoConfig = {
      path: abs,
      ...(rest.includes('--dangerously-skip-permissions') ? { dangerouslySkipPermissions: true } : {}),
      ...(rest.includes('--no-worktree') ? { worktree: false } : {}),
    };
    const saved = saveConfig((current) => ({ repos: { ...current.repos, [repo]: entry } }));
    console.log(`mapeado ${repo} → ${abs} en ${configPath()}`);
    const deprecated = deprecatedRepoFlags(entry);
    if (deprecated.length > 0) console.warn(`aviso: ${deprecated.join(', ')} ${REPO_FLAGS_DEPRECATED}`);
    // avisos no bloqueantes (no es git, el origin es otro repo, hay otro checkout…). con la config
    // ENTERA: sola, los demás repos mapeados del mismo directorio saldrían como checkouts sin mapear.
    const findings = repoFindings(await scanRepos(saved.repos, scrubEnv(process.env)));
    findings.filter((f) => f.issue.repo === repo).forEach((f) => console.warn(`aviso: ${describeFinding(f, false)}`));
    return;
  }

  if (sub === 'discover') {
    const dryRun = rest.includes('--dry-run');
    const base = path.resolve(rest.find((a) => !a.startsWith('--')) ?? '.');
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
      console.error(`directorio no existe: ${base}`);
      process.exitCode = 1;
      return;
    }
    const plan = await planDiscover(base, cfg);
    plan.lines.forEach((line) => console.log(line));
    if (plan.fresh.length === 0) {
      if (plan.checkouts > 0) console.log('nada nuevo que mapear');
      return;
    }
    if (dryRun) {
      console.log(`dry-run: ${plan.fresh.length} repo(s) sin aplicar`);
      return;
    }
    applyDiscover(plan.fresh);
    console.log(`mapeados ${plan.fresh.length} repo(s) en ${configPath()}`);
    return;
  }

  if (sub === 'remove') {
    const [repo] = rest;
    if (!repo || !(repo in cfg.repos)) {
      console.error(repo ? `repo no mapeado: ${repo}` : USAGE);
      process.exitCode = 1;
      return;
    }
    saveConfig((current) => ({ repos: Object.fromEntries(Object.entries(current.repos).filter(([key]) => key !== repo)) }));
    console.log(`eliminado ${repo}`);
    return;
  }

  console.error(USAGE);
  process.exitCode = 1;
}
