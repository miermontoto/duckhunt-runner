// cambios del mapa de repos pedidos desde duckhunt (t#463 fase 2): quitar un repo o cambiar la
// carpeta de uno entre los candidatos que este daemon anunció. regla dura: el server NUNCA mete un
// path. elige un id opaco de la última lista de candidatos (resources/repo/health.ts::repoChoices) y aquí se
// rechaza cualquier id que no esté en ella, que sea de otro repo o cuya carpeta ya no sea un
// checkout de ese repo. quitar un mapeo no borra nada del disco. los errores viajan al server: sin
// paths. el daemon aplica el cambio y guarda solo esas entradas del mapa sobre el fichero
// (config.ts::mergeEntries: un `repos add` de la cli hecho mientras tanto se conserva). se apagan en la
// máquina con `defaults.remoteRepoEdits: false`.
// prove_on y prove_off (t#972) encienden y apagan la prueba de arreglos de un repo (proof-setup.ts) con la misma regla: el id es
// el de los tests que esta máquina reconoció y anunció, y se vuelven a reconocer aquí; nunca llega un comando. encenderla la
// deja sin probar: la prueba el daemon después.

import type { RepoConfig } from './config.js';
import { hasProveFile, provable } from './proof-setup.js';
import { inspectCheckouts } from './resources/repo/health.js';
import { sameRepoKey } from './repo-key.js';
import { REPO_PROOF_ACTION } from './vendor/runner-protocol/index.js';

export const REPO_COMMAND_ACTION = { unmap: 'unmap', remap: 'remap', proveOn: REPO_PROOF_ACTION.on, proveOff: REPO_PROOF_ACTION.off } as const;
export type RepoCommandAction = (typeof REPO_COMMAND_ACTION)[keyof typeof REPO_COMMAND_ACTION];

/** comando pendiente tal como lo entrega POST /api/runner/repo-commands. */
export interface RepoCommand {
  id: number;
  action: RepoCommandAction;
  repo: string;
  candidateId: string | null;
}

/** resultado que vuelve al server (error sin paths). */
export interface RepoCommandResult {
  id: number;
  ok: boolean;
  error?: string;
}

/** resultado de aplicar: el mapa nuevo, lo que se reporta y la línea de log local (con paths). */
export interface AppliedRepoCommand {
  repos: Record<string, RepoConfig>;
  result: RepoCommandResult;
  log: string | null;
}

const ACTIONS = new Set<string>(Object.values(REPO_COMMAND_ACTION));

/** comandos bien formados de la respuesta del server; el resto se descarta. */
export function parseRepoCommands(raw: unknown): RepoCommand[] {
  const list = (raw as { commands?: unknown } | null)?.commands;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c): RepoCommand[] => {
    const { id, action, repo, candidateId } = (c ?? {}) as Record<string, unknown>;
    const valid =
      Number.isSafeInteger(id) &&
      typeof action === 'string' &&
      ACTIONS.has(action) &&
      typeof repo === 'string' &&
      (candidateId === null || candidateId === undefined || typeof candidateId === 'string');
    return valid ? [{ id: id as number, action: action as RepoCommandAction, repo, candidateId: (candidateId as string | undefined) ?? null }] : [];
  });
}

/** el repo con su prueba de arreglos apagada; los comandos que puso la persona se conservan. */
export function withoutProof({ prove, ...repo }: RepoConfig): RepoConfig {
  return prove?.config ? { ...repo, prove: { on: false, config: prove.config } } : repo;
}

const failed = (repos: Record<string, RepoConfig>, id: number, error: string): AppliedRepoCommand => ({ repos, result: { id, ok: false, error }, log: null });

/** aplica un comando sobre el mapa (sin mutarlo); `candidates` = ids → carpeta de la última foto. */
export async function applyRepoCommand(
  repos: Record<string, RepoConfig>,
  cmd: RepoCommand,
  candidates: ReadonlyMap<string, { repo: string; path: string }>,
  env: NodeJS.ProcessEnv,
): Promise<AppliedRepoCommand> {
  const current = Object.hasOwn(repos, cmd.repo) ? repos[cmd.repo]! : null;
  if (cmd.action === REPO_COMMAND_ACTION.unmap) {
    // idempotente: si ya no estaba (lo quitaron por la cli), el pedido está cumplido.
    if (!current) return { repos, result: { id: cmd.id, ok: true }, log: null };
    const rest = Object.fromEntries(Object.entries(repos).filter(([key]) => key !== cmd.repo));
    return { repos: rest, result: { id: cmd.id, ok: true }, log: `quitado ${cmd.repo} (era ${current.path}) desde duckhunt` };
  }
  if (!current) return failed(repos, cmd.id, 'el repo ya no está mapeado en este runner');
  if (cmd.action === REPO_COMMAND_ACTION.proveOff) {
    return { repos: { ...repos, [cmd.repo]: withoutProof(current) }, result: { id: cmd.id, ok: true }, log: `prueba de arreglos de ${cmd.repo} apagada desde duckhunt` };
  }
  if (cmd.action === REPO_COMMAND_ACTION.proveOn) {
    if (await hasProveFile(current.path, env)) return failed(repos, cmd.id, 'el repo ya trae sus propios comandos');
    const found = await provable(current, env);
    if (found === null || found.id !== cmd.candidateId) return failed(repos, cmd.id, 'los tests de este repo han cambiado: vuelve a encenderlo');
    const { checked: _, ...prove } = current.prove ?? { on: true };
    return { repos: { ...repos, [cmd.repo]: { ...current, prove: { ...prove, on: true } } }, result: { id: cmd.id, ok: true }, log: `prueba de arreglos de ${cmd.repo} encendida desde duckhunt` };
  }
  const target = cmd.candidateId ? candidates.get(cmd.candidateId) : undefined;
  if (!target || target.repo !== cmd.repo) return failed(repos, cmd.id, 'carpeta desconocida para este repo: vuelve a elegirla');
  // la foto puede tener minutos: la carpeta se vuelve a comprobar justo antes de mapearla.
  const [state] = await inspectCheckouts([target.path], env);
  if (!state?.root || state.key === null || !sameRepoKey(state.key, cmd.repo)) {
    return failed(repos, cmd.id, 'la carpeta elegida ya no es un checkout de este repo');
  }
  if (current.path === target.path) return { repos, result: { id: cmd.id, ok: true }, log: null };
  // los flags del repo (skip-permissions, sin worktree) son intención del usuario sobre el repo: se conservan.
  return {
    repos: { ...repos, [cmd.repo]: { ...current, path: target.path } },
    result: { id: cmd.id, ok: true },
    log: `${cmd.repo} → ${target.path} (era ${current.path}) desde duckhunt`,
  };
}
