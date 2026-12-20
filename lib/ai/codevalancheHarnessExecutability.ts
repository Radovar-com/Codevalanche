/**
 * Whether a harness can actually EXECUTE, as data the renderer can read.
 *
 * The picker is a client component. It cannot stat a file, and it must not try:
 * the answer depends on the user's own machine, and the only process that can
 * see that machine is the host. So the host computes this projection and sends
 * it, exactly the way the account `connections` projection already travels —
 * path-free, plain, serializable.
 *
 * This module is deliberately PURE. It imports no `node:` builtin, because it is
 * imported by the renderer; the filesystem half lives in
 * `lib/desktop/codevalancheDesktopHarnessExecutabilityAuthority.ts`, which the host
 * imports and the renderer never does.
 *
 * The projection can only ever SUBTRACT from what the registry already admits.
 * It is not a second selection authority — `codevalancheHarnessRegistry` stays the
 * one place that decides which harnesses a driver may be executed by, and this
 * removes the ones that cannot run here, today.
 */

import { CODEVALANCHE_OPENAI_GPT_61_SOL_MODEL_ID } from "./codevalancheModelPolicy.ts"
import { listPackagedSelectableCodevalancheHarnessesForDriver, listSelectableCodevalancheHarnessesForDriver, type CodevalancheHarnessId } from "./codevalancheHarnessRegistry.ts"

/**
 * Why a harness was subtracted. Closed on purpose: a reason the renderer cannot
 * name is a reason the user cannot be told, and "unavailable" with no cause is
 * the shape that makes a broken install look like a missing feature.
 *
 *   absent                the runtime is not installed at all
 *   not_executable        it is there and cannot be run (no resolved
 *                         executable, or the probe itself failed)
 *   unsupported_platform  this build of it does not run on this OS
 *   stale                 installed, runnable, and too old for the contract
 *   not_packaged          its bytes are development-only and an installed build
 *                         does not carry them
 *   model_not_in_harness_catalog
 *                         the harness runs here, and its OWN live catalog for
 *                         the connected identity does not name this model, so
 *                         the run it would start is already known to be refused
 */
export const CODEVALANCHE_HARNESS_EXECUTABILITY_REASONS = [
  "absent",
  "not_executable",
  "unsupported_platform",
  "stale",
  "not_packaged",
  "model_not_in_harness_catalog",
] as const

export type CodevalancheHarnessExecutabilityReason =
  typeof CODEVALANCHE_HARNESS_EXECUTABILITY_REASONS[number]

export type CodevalancheHarnessExecutabilityEntry = {
  readonly harnessId: CodevalancheHarnessId
  readonly executable: boolean
  readonly reason: CodevalancheHarnessExecutabilityReason | null
}

/**
 * The per-OPTION slice the renderer actually reads.
 *
 * Attached to each model option by the host, exactly as the account
 * `connections` projection already is. Carrying it on the option rather than
 * threading a prop through the panel is not a convenience: it means a call site
 * CANNOT forget to consult the authority, because there is no separate argument
 * to omit. It also keeps the reasons next to the option they explain, so the UI
 * can say "Claude Code is out of date" instead of silently showing one fewer row.
 */
export type CodevalancheHarnessAvailability = readonly CodevalancheHarnessExecutabilityEntry[]

export type CodevalancheHarnessExecutabilityProjection = {
  /** True in an INSTALLED build, where development-only bytes do not ship. */
  readonly packaged: boolean
  readonly entries: readonly CodevalancheHarnessExecutabilityEntry[]
}

/**
 * Can this harness run here?
 *
 * FAIL CLOSED: a harness the projection does not mention is not executable. The
 * dangerous default is "assume it runs" — a renderer that has not yet received
 * the host's answer would then offer a harness the host is about to subtract,
 * and the user would meet the refusal one click later instead of never seeing
 * the option.
 */
export function isCodevalancheHarnessExecutable(
  projection: CodevalancheHarnessExecutabilityProjection | null | undefined,
  harnessId: string,
): boolean {
  if (!projection) return false
  const entry = projection.entries.find((candidate) => candidate.harnessId === harnessId)
  return entry?.executable === true
}

/**
 * The harnesses a driver may be executed by AND that can actually run here.
 *
 * The registry answers first and the projection subtracts, in that order, so
 * this can never widen the registry's offer: a driver the registry refuses
 * stays refused however executable everything on disk is. The projection's own
 * `packaged` flag picks which registry list applies, so "installed build" is
 * decided once, by the host, rather than guessed per call site.
 */
export function listExecutableCodevalancheHarnesses(
  projection: CodevalancheHarnessExecutabilityProjection | null | undefined,
  driverId: string,
): readonly CodevalancheHarnessId[] {
  return buildCodevalancheHarnessAvailability(projection, driverId)
    .filter((entry) => entry.executable)
    .map((entry) => entry.harnessId)
}

/**
 * The per-option availability the HOST attaches: every harness the registry
 * admits for this driver, each with whether it can run here and why not.
 *
 * The registry answers first and the projection annotates, in that order, so
 * this can never widen the registry's offer: a driver the registry refuses
 * stays refused however executable everything on disk is. The projection's own
 * `packaged` flag picks which registry list applies, so "installed build" is
 * decided ONCE, by the host, rather than guessed per call site from a
 * build-time constant.
 */
export function buildCodevalancheHarnessAvailability(
  projection: CodevalancheHarnessExecutabilityProjection | null | undefined,
  driverId: string,
): CodevalancheHarnessAvailability {
  if (!projection) return []
  const admitted = projection.packaged
    ? listPackagedSelectableCodevalancheHarnessesForDriver(driverId)
    : listSelectableCodevalancheHarnessesForDriver(driverId)
  return admitted.map((harnessId) => {
    const entry = projection.entries.find((candidate) => candidate.harnessId === harnessId)
    return {
      harnessId,
      executable: entry?.executable === true,
      reason: entry?.executable === true ? null : entry?.reason ?? "absent",
    }
  })
}


export type CodevalancheQualifiedApiCatalogScope = {
  readonly source: "qualified-api-route"
  readonly driverId: "openai"
  readonly harnessId: "codex"
  readonly modelId: typeof CODEVALANCHE_OPENAI_GPT_61_SOL_MODEL_ID
  readonly connectionId: string
  readonly qualifiedVersion: string
}

/**
 * The harnesses an OPTION can actually be run by, read from what the host
 * attached. Fail closed: an option with no availability offers nothing, because
 * a renderer that has not been told cannot responsibly guess.
 */
export function listExecutableCodevalancheHarnessesForAvailability(
  availability: CodevalancheHarnessAvailability | null | undefined,
): readonly CodevalancheHarnessId[] {
  if (!availability) return []
  return availability.filter((entry) => entry.executable).map((entry) => entry.harnessId)
}
