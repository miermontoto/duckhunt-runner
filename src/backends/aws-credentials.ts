// la aws de un run en un backend que tapa ~/.aws a nivel de sistema (t#893: codex por su perfil de permisos, opencode por
// el guard): el daemon resuelve el perfil de la cuenta concedida con la aws cli de la persona (`aws configure
// export-credentials`) y deja en el env del agente solo sus credenciales y su región. la config y las credenciales de las
// demás cuentas siguen tapadas.
// decisiones:
// - solo con un grant de aws en el toolset y en edición con red: sin red la cli no llega a ningún sitio.
// - las de un perfil sso o de rol son temporales y no se renuevan a mitad del segmento: la nota dice hasta cuándo valen.
//   un perfil con claves fijas las da tal cual (paridad con una edición de claude, que lee ~/.aws).
// - no poder exportarlas (sesión sso caducada, una cli anterior a la 2.9) no tumba el run: sigue sin aws, con una nota.
// - ni las credenciales ni la salida de la cli van al log ni al feed.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pushesFreely } from '../toolset/render.js';
import { GRANT_TYPE, type ToolsetV1 } from '../vendor/runner-protocol/index.js';

const execFileP = promisify(execFile);
const AWS_COMMAND = 'aws';
const EXPORT_ARGS = ['configure', 'export-credentials', '--format', 'process'] as const;
const REGION_ARGS = ['configure', 'get', 'region'] as const;
const TIMEOUT_MS = 20_000;
const NO_FILE = '/dev/null';

/** la aws de un segmento: lo que cambia en el env del agente (undefined = la quita) y la nota para el feed. */
export interface AwsSegmentEnv {
  env: NodeJS.ProcessEnv;
  note: string;
}

/** ¿lleva el run una aws que su agente podría usar? (ver cabecera). */
export const wantsAws = (t: ToolsetV1 | null): boolean => t !== null && t.fsWrite && pushesFreely(t) && t.grants.some((g) => g.type === GRANT_TYPE.aws);

const run = async (args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> => (await execFileP(AWS_COMMAND, [...args], { env, timeout: TIMEOUT_MS, encoding: 'utf8' })).stdout.trim();
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** exporta la aws del run (`env`, el que dejó su recurso: resources/aws.ts) a variables de entorno. nunca lanza. */
export async function awsSegmentEnv(env: NodeJS.ProcessEnv): Promise<AwsSegmentEnv> {
  try {
    const c = JSON.parse(await run(EXPORT_ARGS, env)) as Record<string, unknown>;
    const [key, secret] = [text(c.AccessKeyId), text(c.SecretAccessKey)];
    if (key === undefined || secret === undefined) throw new Error('sin claves');
    const region = env.AWS_DEFAULT_REGION ?? env.AWS_REGION ?? (await run(REGION_ARGS, env).catch(() => ''));
    const until = Date.parse(text(c.Expiration) ?? '');
    return {
      env: {
        AWS_ACCESS_KEY_ID: key,
        AWS_SECRET_ACCESS_KEY: secret,
        AWS_SESSION_TOKEN: text(c.SessionToken),
        AWS_PROFILE: undefined,
        AWS_DEFAULT_PROFILE: undefined,
        AWS_CONFIG_FILE: NO_FILE,
        AWS_SHARED_CREDENTIALS_FILE: NO_FILE,
        ...(region ? { AWS_DEFAULT_REGION: region } : {}),
      },
      note: Number.isNaN(until) ? 'aws: credenciales de la cuenta del run' : `aws: credenciales de la cuenta del run, válidas hasta las ${new Date(until).toLocaleTimeString()}`,
    };
  } catch {
    return { env: {}, note: 'aws: no se pudieron obtener las credenciales de la cuenta en esta máquina (¿sesión sso caducada?): el turno sigue sin aws' };
  }
}
