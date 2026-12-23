#!/usr/bin/env node
// cli del daemon de duckhunt (contrato 42): `login` conecta la credencial oauth (audiencia
// /api/runner), `logout` la desvincula desde la máquina (0.11.0, t#465 P12: logout.ts), `repos`/`aws`
// mantienen los mapas locales, `status` diagnostica el kit de la máquina y lo último que duckhunt dijo
// de ella, y el modo por defecto (`start`) arranca el loop de claim. `start` toma antes de nada el lock
// de un solo daemon (daemon-lock.ts) y lo suelta al salir; `login`, `repos` y `aws` con el daemon en
// marcha valen sin reiniciarlo (lo recarga en cada vuelta de su loop). `resource` (t#495, M2) es la cli genérica
// de los recursos de la máquina por tipo: `repos` y `aws` son sus tipos repo y aws (resource.ts).
// (t#495, M6.4) `login <url> --as [id]` da de alta otra plataforma (platform-login.ts), `platforms` las gestiona
// (platforms-cli.ts) y `logout <id>` desvincula una; `login` y `logout` a secas son los de siempre (duckhunt).
// (t#495, M7) `browser` gestiona las sesiones de navegador guardadas por odysea (browser-cli.ts). `run "<prompt>"` lanza
// un run por la plataforma local, sin ningún server (run-cli.ts); `run` sin prompt sigue siendo `start`, obsoleto.
// (t#440 P6) `conformance <backend>` mide qué garantías de seguridad cumple el cli de agente instalado, sin tokens
// (conformance/conformance-cli.ts); cada sonda corre en el subcomando oculto `conformance-probe`. (t#440 P7b)
// `backends verify codex` mide las puertas G1-G17 contra el codex real (backends/codex/verify/).
// (t#660) `setup` es el alta guiada en un comando (setup.ts): conecta, mapea repos y lo deja en marcha como servicio
// (`service install|remove`, service.ts) o en primer plano por la misma ruta que `start`. `login` y `setup` abren el
// navegador con vuelta automática por loopback y dejan pegar el code (`--no-browser`: solo el code).
// (0.49.0) `start` arranca también sin duckhunt con una plataforma v0 vinculada, y `setup <url> --as <id>` vincula una.
// lo que dicen `setup`, `login`, `status` y `logout` sale de messages.ts (inglés, o español con un locale `es`).

import { interactiveAuth, NO_BROWSER_FLAG } from './browser-open.js';
import { configPath, DEFAULT_BASE_URL, loadDaemonConfig } from './config.js';
import { acquireDaemonLock } from './daemon-lock.js';
import { awaitHandoff } from './self-update.js';
import { login, parseLoginArgs } from './oauth.js';
import { logoutCommand } from './logout.js';
import { parsePlatformLoginArgs, platformLogin } from './platform-login.js';
import { platformsCommand } from './platforms-cli.js';
import { RunnerDaemon } from './daemon.js';
import { proveCommand } from './prove-cli.js';
import { reposCommand } from './repos.js';
import { awsCommand } from './aws.js';
import { resourceCommand } from './resource.js';
import { statusCommand } from './status.js';
import { auditCommand } from './audit-cli.js';
import { browserCommand } from './browser-cli.js';
import { RUN_USAGE, runCommand } from './run-cli.js';
import { S3_READ_SUBCOMMAND } from './resources/s3-read.js';
import { s3McpCommand } from './s3-read-server.js';
import { PERMISSION_SUBCOMMAND, permissionMcpCommand } from './permission-server.js';
import { conformanceCommand } from './conformance/conformance-cli.js';
import { backendsCommand } from './backends/codex/verify/codex-verify-cli.js';
import { PROBE_WORKER_SUBCOMMAND, probeWorkerCommand } from './conformance/probe-worker.js';
import { serviceCommand } from './service.js';
import { setupCommand, setupUsage } from './setup.js';
import { messages } from './messages.js';
import { runnerVersion } from './version.js';

const VERBOSE_FLAG = '--verbose';

const USAGE = `duckhunt-runner — daemon local de agent runs

uso:
  duckhunt-runner setup [base-url]           alta guiada: conecta, mapea repos y lo deja en marcha (\`setup --help\`)
  duckhunt-runner setup <url> --as [id]      lo mismo con otra plataforma (sin repos ni aws)
  duckhunt-runner login [base-url] [label] [--no-browser]
                                            conecta el runner (abre el navegador y vuelve solo, o pega el código)
                                            sin base-url apunta a ${DEFAULT_BASE_URL}
  duckhunt-runner login <url> --as [id] [--name <n>] [--trusted]
                                            da de alta otra plataforma (su discovery y su oauth)
  duckhunt-runner logout                     desvincula esta máquina de duckhunt y borra su credencial
  duckhunt-runner logout <id>                lo mismo con otra plataforma
  duckhunt-runner platforms list|pause|resume|remove|expose|unexpose|trust|untrust
                                            las plataformas de esta máquina
  duckhunt-runner status                     kit de esta máquina y lo que duckhunt dice de ella
  duckhunt-runner status --platforms         cada plataforma: estado, cuota, techo, lo expuesto y su auditoría
  duckhunt-runner start [--verbose]          arranca el daemon
  duckhunt-runner service install|remove     lo deja en marcha con tu sesión (systemd --user, launchd) o lo quita
  duckhunt-runner run [flags] "<prompt>"     un run en esta máquina sin server (\`run --help\`)
  duckhunt-runner repos list|add|remove|discover
  duckhunt-runner prove [on|off] [repo]      comprueba con los tests de cada repo los arreglos de los agentes
  duckhunt-runner aws list|add|remove|discover
  duckhunt-runner resource list|add|remove|check [repo|aws|browser]   los recursos de la máquina por tipo
  duckhunt-runner browser login|list|check|remove   sesiones de navegador guardadas (odysea)
  duckhunt-runner audit [--platform <id>] [--since 7d|<fecha>] [--json]   lo que corrió cada plataforma
  duckhunt-runner conformance <backend> [--refresh] [--json]   qué garantías cumple el cli de agente instalado (sin tokens)
  duckhunt-runner backends verify codex [--refresh] [--json]   las puertas G1-G17 contra el codex instalado (sin tokens)
  duckhunt-runner --version

config en ~/.duckhunt-runner.json (otra con DUCKHUNT_RUNNER_CONFIG=<fichero>); scratch, logs y
configs de run en ~/.duckhunt-runner/ (otro con DUCKHUNT_RUNNER_HOME=<dir>).
sin instalar: npx duckhunt-runner@latest <comando> (el servicio de \`service install\` fija la versión que lo instaló).
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--version' || cmd === 'version') {
    console.log(runnerVersion() ?? 'desconocida');
    return;
  }
  if (cmd === 'setup') {
    if (rest.includes('--help') || rest.includes('-h')) {
      console.log(setupUsage());
      return;
    }
    if ((await setupCommand(rest)).foreground) await startDaemon(false);
    return;
  }
  if (cmd === 'service') {
    serviceCommand(rest);
    return;
  }
  if (cmd === 'login') {
    const auth = interactiveAuth(rest);
    const args = rest.filter((a) => a !== NO_BROWSER_FLAG);
    const platform = parsePlatformLoginArgs(args);
    if (platform) {
      await platformLogin(platform, undefined, auth);
      return;
    }
    const { baseUrl, label } = parseLoginArgs(args);
    await login(baseUrl, label, auth);
    return;
  }
  if (cmd === 'logout') {
    await logoutCommand(rest[0]);
    return;
  }
  if (cmd === 'platforms') {
    await platformsCommand(rest);
    return;
  }
  if (cmd === 'status') {
    await statusCommand(rest);
    return;
  }
  if (cmd === 'repos') {
    await reposCommand(rest);
    return;
  }
  if (cmd === 'prove') {
    await proveCommand(rest);
    return;
  }
  if (cmd === 'aws') {
    await awsCommand(rest);
    return;
  }
  if (cmd === 'audit') {
    auditCommand(rest);
    return;
  }
  if (cmd === 'resource') {
    await resourceCommand(rest);
    return;
  }
  if (cmd === 'browser') {
    await browserCommand(rest);
    return;
  }
  // oculto: el servidor mcp de lectura s3 que lanza el cli de un run (resources/s3-read.ts), no un comando del usuario.
  if (cmd === S3_READ_SUBCOMMAND) {
    await s3McpCommand();
    return;
  }
  // oculto: la tool de permisos de una conversación en edición que lanza el cli de un run (permission-server.ts, t#527).
  if (cmd === PERMISSION_SUBCOMMAND) {
    await permissionMcpCommand();
    return;
  }
  if (cmd === 'conformance') {
    process.exitCode = await conformanceCommand(rest);
    return;
  }
  if (cmd === 'backends') {
    process.exitCode = await backendsCommand(rest);
    return;
  }
  // oculto: el proceso de una sonda de conformidad, con el env de su entorno canario (conformance/probe-worker.ts).
  if (cmd === PROBE_WORKER_SUBCOMMAND) {
    await probeWorkerCommand(rest);
    return;
  }
  if (cmd === 'run' && rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
    console.log(RUN_USAGE);
    return;
  }
  // `run` con prompt o flags es la plataforma local; sin nada (o solo --verbose), el alias viejo de `start`.
  if (cmd === 'run' && rest.some((a) => a !== VERBOSE_FLAG)) {
    process.exit(await runCommand(rest));
  }
  if (cmd === 'run') console.warn('[runner] `run` sin prompt arranca el daemon como `start`: está obsoleto, usa `duckhunt-runner start`');
  if (cmd !== undefined && cmd !== 'start' && cmd !== 'run') {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  await startDaemon(rest.includes(VERBOSE_FLAG));
}

// el loop de claim (`start`, y `setup` en primer plano): el lock de un solo daemon y la salida con su código.
async function startDaemon(verboseLog: boolean): Promise<void> {
  const cfg = loadDaemonConfig();
  if (!cfg) {
    console.error(messages().start.noConfig(configPath()));
    process.exitCode = 1;
    return;
  }
  // el relevo de una actualización desde duckhunt (t#670) espera a que salga el daemon al que sustituye.
  await awaitHandoff();
  process.once('exit', acquireDaemonLock());
  // salida explícita: los sockets keep-alive de fetch no deben alargar la parada.
  process.exit(await new RunnerDaemon(cfg, { verboseLog }).run());
}

main().catch((err) => {
  console.error(`[runner] ${(err as Error).message}`);
  process.exitCode = 1;
});
