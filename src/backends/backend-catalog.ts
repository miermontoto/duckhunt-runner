// el catálogo de modelos de un backend que no es claude (t#440 P12): lo que su cli dice que puede usar con la cuenta de
// la persona (codex: model/list del app-server; opencode: las opciones `model` de su sesión acp), con los esfuerzos de
// cada modelo. el driver lo anuncia (`models` del protocolo y las capabilities model y effort) y con él valida lo que
// pide el claim: un modelo fuera del catálogo no se le pasa al cli.
// decisiones:
// - se lee en segundo plano (una sola lectura a la vez) al detectar y cuando caduca (CATALOG_TTL_MS); mientras no hay
//   uno, el backend corre con el modelo de la máquina y no anuncia modelo ni esfuerzo.
// - una lectura que falla deja el catálogo anterior (si lo había) y se reintenta antes (CATALOG_RETRY_MS).
// - el esfuerzo del cable (RUN_EFFORT) se ajusta a los del modelo: el mismo si lo tiene; si no, el más cercano en la
//   escala (a igual distancia, el menor). un modelo sin ninguno de la escala corre con el suyo.

import { BACKEND_MODEL_MAX_CHARS, BACKEND_MODELS_MAX, RUN_EFFORT_LEVELS, type RunEffort } from '../vendor/runner-protocol/index.js';

/** un modelo del catálogo: su id (lo que se le pasa al cli), los esfuerzos que admite (los de su cli, tal cual) y si es el
 *  que usa el cli sin elegir ninguno. */
export interface BackendModel {
  id: string;
  efforts: readonly string[];
  isDefault?: boolean;
}

/** cuánto vale un catálogo leído y cuánto se espera tras una lectura fallida. */
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
export const CATALOG_RETRY_MS = 5 * 60 * 1000;

// un id que se puede anunciar: lo que el server guarda (BACKEND_MODEL_MAX_CHARS) y sin espacios ni controles.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

/** los modelos con forma, sin repetir y recortados a lo que el protocolo anuncia. */
export const boundedModels = (models: readonly BackendModel[]): BackendModel[] =>
  [...new Map(models.filter((m) => m.id.length <= BACKEND_MODEL_MAX_CHARS && MODEL_ID_RE.test(m.id)).map((m) => [m.id, m])).values()].slice(0, BACKEND_MODELS_MAX);

/** el esfuerzo del cable ajustado a los que admite el modelo (ver cabecera); null = ninguno de la escala. */
export function nearestEffort(asked: RunEffort, supported: readonly string[]): RunEffort | null {
  const rank = RUN_EFFORT_LEVELS.indexOf(asked);
  const own = RUN_EFFORT_LEVELS.filter((l) => supported.includes(l));
  if (own.length === 0) return null;
  return own.reduce((best, l) => {
    const d = Math.abs(RUN_EFFORT_LEVELS.indexOf(l) - rank);
    const b = Math.abs(RUN_EFFORT_LEVELS.indexOf(best) - rank);
    return d < b ? l : best;
  });
}

/** el catálogo de un driver: lo último leído, su lectura en segundo plano y lo que anuncia (ver cabecera). */
export class BackendCatalog {
  private models: BackendModel[] = [];
  private nextAt = 0;
  private reading: Promise<void> | null = null;

  constructor(
    private readonly label: string,
    private readonly read: () => Promise<readonly BackendModel[]>,
    private readonly now: () => number = Date.now,
  ) {}

  /** los modelos leídos (vacío = sin catálogo todavía); si caducó, pide otra lectura sin esperarla. */
  list(): readonly BackendModel[] {
    if (this.now() >= this.nextAt) void this.refresh();
    return this.models;
  }

  /** el modelo `id` si está en el catálogo; sin id, el que usa el cli por defecto. */
  find(id: string | null): BackendModel | null {
    return this.models.find((m) => (id === null ? m.isDefault === true : m.id === id)) ?? null;
  }

  /** el modelo y el esfuerzo que se le pasan al cli para lo que pide el claim: un modelo fuera del catálogo no (el de la
   *  máquina) y el esfuerzo ajustado a los de ese modelo (o a los del de por defecto). */
  resolve(model: string | null | undefined, effort: string | null | undefined): { model: string | null; effort: RunEffort | null; dropped: string[] } {
    const own = model ? this.find(model) : null;
    const target = own ?? this.find(null);
    const asked = effort && (RUN_EFFORT_LEVELS as readonly string[]).includes(effort) ? (effort as RunEffort) : null;
    return {
      model: own?.id ?? null,
      effort: asked !== null && target !== null ? nearestEffort(asked, target.efforts) : null,
      dropped: [...(model && own === null ? [`model ${model}`] : []), ...(effort && (asked === null || target === null) ? [`effort ${effort}`] : [])],
    };
  }

  /** ¿algún modelo admite algún esfuerzo de la escala del cable? */
  hasEfforts(): boolean {
    return this.models.some((m) => RUN_EFFORT_LEVELS.some((l) => m.efforts.includes(l)));
  }

  /** lee el catálogo (una lectura a la vez); nunca lanza. */
  refresh(): Promise<void> {
    if (this.reading !== null) return this.reading;
    this.reading = (async () => {
      try {
        const read = boundedModels(await this.read());
        if (read.length > 0) this.models = read;
        this.nextAt = this.now() + (read.length > 0 ? CATALOG_TTL_MS : CATALOG_RETRY_MS);
      } catch (err) {
        console.error(`[runner] ${this.label}: no se pudo leer el catálogo de modelos: ${(err as Error).message}`);
        this.nextAt = this.now() + CATALOG_RETRY_MS;
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }
}
