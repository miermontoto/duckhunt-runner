// lo que la cli le dice a la persona sale en el idioma del locale (messages.ts, 0.49.0): los tests que miran sus
// textos en español lo fijan. solo LANG y vacías las que mandan sobre ella; no lo fija nadie que lance git (sus
// mensajes también siguen el locale).

export const SPANISH_ENV: Readonly<Record<string, string>> = { LC_ALL: '', LC_MESSAGES: '', LANG: 'es_ES.UTF-8' };

/** fija el español en el proceso del fichero de test. */
export function pinSpanish(): void {
  Object.assign(process.env, SPANISH_ENV);
}

/** `fn` con el entorno de `env` encima del del proceso, que vuelve como estaba al acabar. */
export async function withEnv<T>(env: Readonly<Record<string, string>>, fn: () => T | Promise<T>): Promise<T> {
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    saved.forEach(([key, value]) => (value === undefined ? delete process.env[key] : (process.env[key] = value)));
  }
}
