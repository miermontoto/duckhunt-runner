// `duckhunt-runner logout` (0.11.0, t#465 P12): desvincula ESTA máquina desde ella misma. pide al server
// que la desvincule (POST /api/runner/unpair con su propia credencial: revoca la credencial, borra su fila
// y cancela sus runs en marcha, lo mismo que el × de Ajustes → Agentes → Máquinas) y borra la credencial
// local. mapas, defaults y la identidad de la máquina se quedan: un `login` posterior la vuelve a vincular.
// decisiones:
// - un 404 (duckhunt anterior a 0.11, sin el endpoint) o una credencial que ya no valía (desvinculada desde
//   la web, revocada o caducada) borran solo la local, avisando; un fallo de red o un 5xx no borran nada
//   (la credencial seguiría viva en el server): se puede reintentar.
// - con el daemon en marcha no se le manda nada: su siguiente llamada ve la credencial rechazada y para
//   solo (daemon.ts::platformRejected). desde t#510 el daemon también borra la credencial rechazada, así
//   que desvincular desde la web ya no pide este comando en la máquina.
// - (t#495, M6.4) `logout <id>` hace lo mismo con OTRA plataforma: la desvincula en su server con su credencial y su
//   protocolo, y borra solo esa credencial (su exposición, su techo y lo demás se quedan; `platforms remove` la
//   quita entera). `logout` a secas (o `logout duckhunt`) es el de siempre.
// - (0.49.0) lo que dice sale de messages.ts. sin credencial de duckhunt, `logout` a secas no desvincula ninguna otra:
//   dice cuáles hay vinculadas y cómo desvincular una (`logout <id>`).

import path from 'node:path';
import { configPath, loadConfigV2, loadStoredConfig, pairedPlatforms, saveConfig, saveConfigV2, type RunnerCredential } from './config.js';
import { daemonLockHolder } from './daemon-lock.js';
import { messages } from './messages.js';
import { clearServerState } from './server-state.js';
import { LEGACY_PLATFORM_ID } from './paths.js';
import { Duckhunt42Platform } from './platforms/duckhunt42.js';
import { PLATFORM_FACTORIES } from './platforms/factories.js';
import { HttpTransport } from './platforms/http-transport.js';
import type { Protocol, UnpairOutcome } from './platforms/platform.js';

export type { UnpairOutcome };

/** pide al server que desvincule la máquina de esta credencial (platforms/duckhunt42.ts::unpair). lanza ante un
 *  fallo de red o un error del server. */
export function unpairOnServer(cred: RunnerCredential): Promise<UnpairOutcome> {
  return new Duckhunt42Platform(LEGACY_PLATFORM_ID, new HttpTransport(cred)).unpair();
}

/** borra la credencial de la config (y lo último que dijo el server), dejando todo lo demás. */
export function wipeCredential(): void {
  saveConfig(() => ({ clientId: undefined, refreshToken: undefined, replacesClientId: undefined }));
  clearServerState(LEGACY_PLATFORM_ID);
}

/** desvincula la plataforma `id` en su server con su credencial y su protocolo; null = un protocolo que este runner
 *  no habla (no se le puede pedir). lanza ante un fallo de red o un error del server. */
export function unpairPlatform(id: string, credential: RunnerCredential, protocol: string | undefined): Promise<UnpairOutcome> | null {
  const factory = protocol !== undefined && Object.hasOwn(PLATFORM_FACTORIES, protocol) ? PLATFORM_FACTORIES[protocol as Protocol] : undefined;
  return factory ? factory(id, credential).unpair() : null;
}

/** lo que dijo el server al desvincular la plataforma `id`, para la cli (`logout <id>`, `platforms remove`). */
export function reportUnpair(id: string, outcome: UnpairOutcome | null, protocol: string | undefined): void {
  const m = messages().logout;
  if (outcome === null) console.warn(m.notSpoken(id, protocol ?? m.noProtocol));
  else if (outcome.kind === 'unsupported') console.warn(m.cannotUnpair(id));
  else if (outcome.kind === 'gone') console.log(m.gone(id));
  else console.log(m.unpaired(id, outcome.canceled));
}

// `logout <id>` de una plataforma que no es duckhunt (ver cabecera).
async function platformLogout(id: string): Promise<void> {
  const m = messages().logout;
  const platform = loadConfigV2()?.platforms[id];
  if (!platform) {
    console.error(m.noSuchPlatform(id, configPath()));
    process.exitCode = 1;
    return;
  }
  if (!platform.credential) {
    console.log(m.platformNoCredential(id, configPath()));
    clearServerState(id);
    return;
  }
  const daemon = daemonLockHolder();
  if (daemon?.config === path.resolve(configPath())) console.warn(m.daemonStopsClaiming(daemon.pid, id));
  const outcome = await (unpairPlatform(id, platform.credential, platform.protocol) ?? Promise.resolve(null));
  saveConfigV2((cfg) => {
    const current = cfg.platforms[id];
    if (!current?.credential) return null;
    const { credential: _, ...rest } = current;
    return { ...cfg, platforms: { ...cfg.platforms, [id]: rest } };
  });
  clearServerState(id);
  reportUnpair(id, outcome, platform.protocol);
  console.log(m.platformDeleted(id, configPath()));
}

export async function logoutCommand(id?: string): Promise<void> {
  if (id !== undefined && id !== LEGACY_PLATFORM_ID) return platformLogout(id);
  const m = messages().logout;
  const cfg = loadStoredConfig();
  if (!cfg?.baseUrl || !cfg.clientId || !cfg.refreshToken) {
    console.log(m.noCredential(configPath()));
    const v2 = loadConfigV2();
    const others = (v2 ? pairedPlatforms(v2) : []).map(([other]) => other);
    if (others.length > 0) console.log(m.otherPlatforms(others.join(', ')));
    clearServerState(LEGACY_PLATFORM_ID);
    return;
  }
  const daemon = daemonLockHolder();
  if (daemon?.config === path.resolve(configPath())) console.warn(m.daemonWillStop(daemon.pid));
  const outcome = await unpairOnServer({ baseUrl: cfg.baseUrl, clientId: cfg.clientId, refreshToken: cfg.refreshToken });
  wipeCredential();
  if (outcome.kind === 'unsupported') console.warn(m.legacyUnsupported(cfg.baseUrl));
  else if (outcome.kind === 'gone') console.log(m.legacyGone);
  else console.log(m.legacyUnpaired(cfg.baseUrl, outcome.canceled));
  console.log(m.legacyDeleted(configPath()));
}
