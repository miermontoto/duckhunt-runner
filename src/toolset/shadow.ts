// toolset_v1 en sombra (t#495, M5): el daemon renderiza el toolset que mandó la plataforma (cortado por el techo
// que el usuario le puso) y lo compara con las listas de tools que trajo el claim, que son las que siguen mandando.
// el resultado viaja en el status del segmento (toolsetShadow) y, si no casa, se loguea aquí también.
// decisiones:
// - se compara con las listas TAL CUAL las mandó el server, antes de lo que el parse del claim les añade o quita
//   (el deny forzado de lectura, las `Bash(aws …)` que no reconoce): eso es del daemon con cualquier toolset.
// - casar = las mismas ids en cada lista (como conjunto: el cli no mira el orden) y el mismo permission mode.
// - una diferencia que explica una decisión, no un fallo del render, se nombra en `known`
//   (TOOLSET_SHADOW_KNOWN): la aws en lectura de un run sin grant de aws (el kit legacy la da con la identidad por
//   defecto de la máquina; toolset_v1 no) y la de un server anterior a la tabla de operaciones (0.50.0, R1b,
//   aws_read_allowlist: rinde verbos por prefijo y el deny de antes). para esa, las listas del server se comparan ya
//   estrechadas como las estrecha el parse del claim (awsReadRulesWithin) y con el deny de la aws en lectura del
//   protocolo, y el diff que viaja es el de esas: lo que quede es lo que no explica la tabla. `explained` dice si la
//   diferencia es SOLO lo conocido, calculado sobre el diff entero: viaja en la sombra y el server solo avisa de lo
//   que no está explicado.
// - el diff se recorta a los topes del server (RUNNER_TOOLSET_SHADOW_*): es para un log, no para reproducir el kit.

import {
  AGENT_AWS_READ_DENIED_RULES,
  GRANT_TYPE,
  RUNNER_TOOLSET_SHADOW_ID_MAX_CHARS,
  RUNNER_TOOLSET_SHADOW_IDS_MAX,
  TOOLSET_SHADOW_KNOWN,
  TOOLSET_SHELL,
  type ToolsetShadow,
  type ToolsetShadowDiff,
  type ToolsetV1,
} from '../vendor/runner-protocol/index.js';
import { narrowAwsRead } from '../claim.js';
import type { ToolsetCeiling } from '../platforms/types.js';
import { intersectToolset } from './intersect.js';
import { approvalsNarrowed, AWS_READ_ALLOWED, renderClaudeTools, type ClaudeTools, type RenderContext } from './render.js';

const AWS_READ_ALLOWED_SET: ReadonlySet<string> = new Set(AWS_READ_ALLOWED);

/** las listas del server con su aws en lectura como la deja el parse del claim (ver cabecera): las `Bash(aws …)` de un
 *  toolset de shell de lectura, estrechadas a la tabla (claim.ts::narrowAwsRead), y el deny de la aws en lectura. */
export function withAwsAllowlist(server: ClaudeTools, t: ToolsetV1): ClaudeTools {
  if (t.shell !== TOOLSET_SHELL.read) return server;
  return {
    ...server,
    allowed: narrowAwsRead(server.allowed).allowed,
    disallowed: Array.from(new Set([...server.disallowed, ...AGENT_AWS_READ_DENIED_RULES])),
  };
}

// lo de `a` que no está en `b`, en el orden de `a`.
const missingFrom = (a: readonly string[], b: readonly string[]): string[] => {
  const inB = new Set(b);
  return a.filter((id) => !inB.has(id));
};

// las mismas ids, como conjunto (el cli no mira el orden).
const sameIds = (a: readonly string[], b: readonly string[]): boolean => missingFrom(a, b).length === 0 && missingFrom(b, a).length === 0;

const clipIds = (ids: readonly string[]): string[] => ids.slice(0, RUNNER_TOOLSET_SHADOW_IDS_MAX).map((id) => id.slice(0, RUNNER_TOOLSET_SHADOW_ID_MAX_CHARS));

/** la sombra de un toolset ya cortado frente a las listas del server (ver cabecera). */
export function compareToolset(server: ClaudeTools, t: ToolsetV1, ctx: RenderContext): ToolsetShadow {
  const rendered = renderClaudeTools(t, ctx);
  const match = server.permissionMode === rendered.permissionMode && sameIds(server.allowed, rendered.allowed) && sameIds(server.disallowed, rendered.disallowed);
  if (match) return { match, explained: true, known: [], diff: null };
  const normalized = withAwsAllowlist(server, t);
  const awsReadAllowlist = normalized !== server && (!sameIds(normalized.allowed, server.allowed) || !sameIds(normalized.disallowed, server.disallowed));
  const diff: ToolsetShadowDiff = {
    allowedMissing: missingFrom(normalized.allowed, rendered.allowed),
    allowedExtra: missingFrom(rendered.allowed, normalized.allowed),
    disallowedMissing: missingFrom(normalized.disallowed, rendered.disallowed),
    disallowedExtra: missingFrom(rendered.disallowed, normalized.disallowed),
    permissionMode: rendered.permissionMode === server.permissionMode ? null : rendered.permissionMode,
  };
  const rest = [diff.allowedExtra, diff.disallowedMissing, diff.disallowedExtra];
  const awsWithoutGrant =
    t.shell === TOOLSET_SHELL.read &&
    ctx.awsCli &&
    !t.grants.some((g) => g.type === GRANT_TYPE.aws) &&
    diff.allowedMissing.some((id) => AWS_READ_ALLOWED_SET.has(id));
  // sobre el diff entero, antes de recortar: lo que falta fuera de los patrones de la aws no está explicado.
  const unexplained = awsWithoutGrant ? diff.allowedMissing.filter((id) => !AWS_READ_ALLOWED_SET.has(id)) : diff.allowedMissing;
  return {
    match,
    explained: diff.permissionMode === null && [unexplained, ...rest].every((ids) => ids.length === 0),
    known: [...(awsWithoutGrant ? [TOOLSET_SHADOW_KNOWN.awsWithoutGrant] : []), ...(awsReadAllowlist ? [TOOLSET_SHADOW_KNOWN.awsReadAllowlist] : [])],
    diff: {
      allowedMissing: clipIds(diff.allowedMissing),
      allowedExtra: clipIds(diff.allowedExtra),
      disallowedMissing: clipIds(diff.disallowedMissing),
      disallowedExtra: clipIds(diff.disallowedExtra),
      permissionMode: diff.permissionMode,
    },
  };
}

/** lo que el claim trae para la sombra: el toolset y las listas del server tal cual llegaron. */
export interface ShadowSource {
  toolset: ToolsetV1;
  server: ClaudeTools;
}

/** la sombra de un claim: su toolset ∩ el techo de la plataforma frente a sus listas, con lo que el techo recortó (y las
 *  approvals que el toolset efectivo ya no concede, render.ts::approvalsFor). */
export function shadowOf(source: ShadowSource, ceiling: ToolsetCeiling, ctx: RenderContext): { shadow: ToolsetShadow; narrowed: string[] } {
  const { toolset, narrowed } = intersectToolset(source.toolset, ceiling);
  return { shadow: compareToolset(source.server, toolset, ctx), narrowed: [...narrowed, ...approvalsNarrowed(toolset, ctx)] };
}
