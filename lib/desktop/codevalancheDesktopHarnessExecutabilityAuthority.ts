/**
 * The HOST half of harness executability: turn what this machine actually has
 * into the path-free projection the renderer reads
 * (`lib/ai/codevalancheHarnessExecutability.ts`).
 *
 * WHY THIS EXISTS. The registry decides which harnesses a driver MAY be
 * executed by. Nothing decided whether the chosen one could run: the picker
 * offered a harness, the user picked it, and the execution authority refused a
 * click later — `deepseek_harness_unavailable` for a checkout that was never
 * provisioned, or a Claude Code binding on a machine with no Claude Code. The
 * previous change opened an `isHarnessExecutable` seam and nothing passed one.
 * This is what passes one.
 *
 * NOTHING IS RE-PROBED HERE. The runtime inventory already qualifies every CLI
 * on the models route — discovery, version compatibility, readiness — and
 * spawning those probes a second time would both cost twice and let the two
 * answers disagree. This reads that verdict. The single exception is the
 * DeepSeek harness, which is not a CLI and has no inventory row; its checkout
 * resolver is injected so this module stays testable and so the caller keeps
 * ownership of when the filesystem is touched.
 */

import {
  CODEVALANCHE_HARNESS_REGISTRY,
  type CodevalancheHarnessId,
} from "../ai/codevalancheHarnessRegistry.ts"
import type {
  CodevalancheHarnessExecutabilityEntry,
  CodevalancheHarnessExecutabilityProjection,
  CodevalancheHarnessExecutabilityReason,
} from "../ai/codevalancheHarnessExecutability.ts"

/**
 * The inventory row this authority reads, narrowed to the fields it judges on.
 * Structural on purpose: the runtime inventory owns the full shape, and copying
 * it here would create a second declaration to keep in step.
 */
export type CodevalancheDesktopHarnessCliQualificationInput = {
  readonly detectedVersion?: string | null
  readonly cliId: string
  readonly state: string
  readonly executablePath?: string | null
  readonly compatibility?: { readonly kind?: string | null } | null
}

/**
 * Which CLI proves which harness. Declared, not inferred from a name match:
 * `claude` and `claude-code` differ, and a silent mismatch would read as
 * "not installed" for a CLI the user has.
 */
const CODEVALANCHE_DESKTOP_HARNESS_CLI_IDS: Readonly<Partial<Record<CodevalancheHarnessId, string>>> = {
  "claude-code": "claude",
  codex: "codex",
  // The `gemini` qualification row already discovers, version-probes and reads
  // the sign-in state of @google/gemini-cli. Binding the harness to that row is
  // what makes the models route publish the Gemini CLI chip ONLY on a machine
  // that has the binary: with no row, `readCliVerdict` answers `absent` and the
  // harness is subtracted before the picker ever sees it.
  "gemini-cli": "gemini",
}

function readCliVerdict(
  qualification: CodevalancheDesktopHarnessCliQualificationInput | undefined,
): CodevalancheHarnessExecutabilityReason | null {
  // Every branch below returns explicitly. This function used to `break` out
  // of a `switch` and continue; Turbopack's production minifier inlined that
  // shape into resolveHarnessReason and DROPPED everything after the switch,
  // so a `ready` CLI compiled to "absent" in the packaged app while every
  // source-level test stayed green. Straight-line returns compile faithfully.
  //
  // No row at all is not "fine by default" — it is no evidence, and no evidence
  // is a refusal on a question about whether a process can be spawned.
  if (!qualification) return "absent"
  const state = qualification.state
  if (state === "missing") return "absent"
  if (state === "unsupported") return "unsupported_platform"
  if (state !== "installed" && state !== "auth_required" && state !== "ready") {
    // "error", plus any state this build has never seen. Fail closed: a future
    // inventory that grows a verdict must be taught what it means, not
    // silently trusted.
    return "not_executable"
  }
  // Qualified, but with nothing to run. `auth_required` still counts as
  // executable: the harness EXISTS and can be launched, and signing in is the
  // user's next step inside it — hiding the option would hide the way in.
  if (!qualification.executablePath) return "not_executable"
  // Compatibility is independently authoritative. It is not enough that a
  // path happened to be discovered: only a vocabulary this build explicitly
  // understands may vouch for executing it. `not_asserted` is an explicit
  // admission — Codevalanche has no minimum to enforce — while an unreadable or
  // future verdict is no evidence and must not be upgraded into runnable.
  const compatibility = qualification.compatibility?.kind
  if (compatibility === "supported" || compatibility === "not_asserted") return null
  if (compatibility === "unsupported") return "stale"
  return "not_executable"
}

export function resolveCodevalancheDesktopHarnessExecutability(input: {
  /** True in an INSTALLED build. Decided once, by the host. */
  readonly packaged: boolean
  readonly cliQualifications: readonly CodevalancheDesktopHarnessCliQualificationInput[]
  /** The DeepSeek checkout probe; returns null when it is not provisioned. */
  readonly resolveDeepseekHarnessEntry?: () => unknown
  readonly zcodeNativeReady?: boolean
}): CodevalancheHarnessExecutabilityProjection {
  const byCliId = new Map<string, CodevalancheDesktopHarnessCliQualificationInput>()
  for (const qualification of input.cliQualifications) {
    if (qualification && typeof qualification.cliId === "string") {
      byCliId.set(qualification.cliId, qualification)
    }
  }

  const entries: CodevalancheHarnessExecutabilityEntry[] = CODEVALANCHE_HARNESS_REGISTRY.map((descriptor) => {
    const reason = resolveHarnessReason(descriptor.id, descriptor.packagedAvailability, input, byCliId)
    return { harnessId: descriptor.id, executable: reason === null, reason }
  })

  return { packaged: input.packaged, entries }
}

function resolveHarnessReason(
  harnessId: CodevalancheHarnessId,
  packagedAvailability: string,
  input: {
    readonly packaged: boolean
    readonly resolveDeepseekHarnessEntry?: () => unknown
    readonly zcodeNativeReady?: boolean
  },
  byCliId: ReadonlyMap<string, CodevalancheDesktopHarnessCliQualificationInput>,
): CodevalancheHarnessExecutabilityReason | null {
  // An installed build does not carry development-only bytes, so nothing on
  // disk can make one runnable there. This is checked FIRST and independently
  // of any probe: a fully provisioned checkout sitting beside an installed app
  // is still not what that app ships, and offering it would advertise a run the
  // app would refuse.
  if (input.packaged && packagedAvailability === "development_only") return "not_packaged"
  if (harnessId === "zcode") return input.zcodeNativeReady === true ? null : "not_executable"

  const cliId = CODEVALANCHE_DESKTOP_HARNESS_CLI_IDS[harnessId]
  if (cliId) return readCliVerdict(byCliId.get(cliId))

  // The DeepSeek harness is a pinned upstream CHECKOUT, not a CLI: it has no
  // inventory row, and "is it provisioned" is the only question that decides it.
  if (harnessId === "deepseek-harness") {
    if (!input.resolveDeepseekHarnessEntry) return "absent"
    try {
      return input.resolveDeepseekHarnessEntry() ? null : "absent"
    } catch {
      // A probe that threw proved nothing; it does not prove availability.
      return "not_executable"
    }
  }

  // A harness with no declared evidence source at all. The registry may still
  // refuse it for its own reasons; this only declines to vouch for it.
  return "absent"
}
