/**
 * Canonical payload in, evidence slice out. The seam where this feature
 * BORROWS Codevalanche's truth instead of re-deriving it.
 *
 * Every function here is a pure projection of a response body that some
 * existing Codevalanche endpoint already produces. None of them fetches, none of
 * them decides product behaviour, and none of them recomputes something an
 * endpoint already computed — the Local AI reader, for instance, carries the
 * canonical `firstRun` step through rather than re-running the hardware ladder,
 * because that ladder is owned by the Rust admission authority and a second
 * implementation of it would be a second answer.
 *
 * THE PARSING POSTURE IS FAIL-CLOSED, AND IT MATTERS MOST HERE. These functions
 * read untyped JSON. A permissive reader that treats a missing field as `false`
 * would turn "the endpoint changed shape" into "nothing is signed in", which is
 * merely wrong — but a permissive reader that treats a missing field as `true`
 * would turn it into a green tick, which is the thing this feature exists not
 * to do. So: an unrecognisable payload is a FAILED read carrying its reason,
 * never an empty successful one. `state: "failed"` is a state the checks know
 * how to show; `{}` is not.
 */

import { reviewWire } from "../../generated/contracts/workspace-routes/review-replies.ts"
import { findCodevalancheDesktopLocalAiCatalogModel, parseCodevalancheDesktopLocalAiMemoryGuidance } from "../codevalancheDesktopLocalAiCatalog.ts"
import { isCodevalancheOnboardingAppOwnedWorkspace } from "./codevalancheOnboardingWorkspaces.ts"
import type {
  CodevalancheOnboardingCompanionEvidence,
  CodevalancheOnboardingDetectedCliEvidence,
  CodevalancheOnboardingDetectedCliId,
  CodevalancheOnboardingFirstTaskEvidence,
  CodevalancheOnboardingHarnessConnection,
  CodevalancheOnboardingHarnessEvidence,
  CodevalancheOnboardingHarnessId,
  CodevalancheOnboardingLocalAiEvidence,
  CodevalancheOnboardingProjectEvidence,
  CodevalancheOnboardingProvidersEvidence,
  CodevalancheOnboardingStarterModelMemory,
} from "./codevalancheOnboardingEvidence.ts"

/**
 * The two native harnesses, and the provider id each one answers under in the
 * runtime inventory. `anthropic-cli` rather than `anthropic`: the API-key
 * provider and the CLI session are different rows with different truths, and
 * this step is about the CLI.
 */
const CODEVALANCHE_ONBOARDING_HARNESS_PROVIDER_IDS: readonly {
  readonly harnessId: CodevalancheOnboardingHarnessId
  readonly providerId: string
  readonly fallbackLabel: string
}[] = [
  { harnessId: "claude-code", providerId: "anthropic-cli", fallbackLabel: "Claude Code" },
  { harnessId: "codex", providerId: "codex", fallbackLabel: "Codex" },
]

// ---------------------------------------------------------------------------
// Providers  ←  GET /api/codevalanche-desktop/providers/inventory
// ---------------------------------------------------------------------------

export function readCodevalancheOnboardingProvidersEvidence(
  payload: unknown,
): CodevalancheOnboardingProvidersEvidence {
  const failed = (error: string): CodevalancheOnboardingProvidersEvidence => ({
    state: "failed",
    observedAt: null,
    stale: false,
    error,
    harnesses: [],
  })

  if (!isRecord(payload)) return failed("The runtime inventory did not answer with a readable body.")
  if (payload.ok === false) {
    return failed(readString(payload.error) ?? "The runtime inventory refused.")
  }
  const inventory = payload.inventory
  if (!isRecord(inventory)) return failed("The runtime inventory answered without an inventory.")
  // Schema pin. A body from a build whose contract this one does not know is
  // refused rather than best-guessed: reading unknown fields optimistically is
  // exactly how a shape change becomes a false green tick.
  if (inventory.schema !== "codevalanche.desktop.runtime-inventory@2") {
    return failed(`This build cannot read runtime inventory schema "${String(inventory.schema)}".`)
  }
  const providers = Array.isArray(inventory.providers) ? inventory.providers : []
  const freshness = isRecord(inventory.freshness) ? inventory.freshness : null

  return {
    state: "read",
    observedAt: readString(inventory.observedAt),
    // "observed" is the only source that means a live probe. Both cache arms
    // are memories, and a memory of a signed-in session is not a session.
    stale: freshness?.source !== "observed",
    error: null,
    harnesses: CODEVALANCHE_ONBOARDING_HARNESS_PROVIDER_IDS.map((harness) =>
      readHarnessRow(harness, providers)),
    detectedClis: readCodevalancheOnboardingDetectedClis(providers),
  }
}

/**
 * The CLIs beyond Claude Code and Codex, one entry per CLI the inventory lists.
 * A CLI is found by its `cli.cliId`, not by the provider id, because that is
 * the key the inventory attaches it under (Gemini CLI under `gemini`, Kimi
 * under `moonshot`, ZCode under `zai-plan`).
 */
const CODEVALANCHE_ONBOARDING_DETECTED_CLI_IDS: readonly CodevalancheOnboardingDetectedCliId[] = ["gemini", "kimi", "zcode"]

export function readCodevalancheOnboardingDetectedClis(
  providers: readonly unknown[],
): readonly CodevalancheOnboardingDetectedCliEvidence[] {
  return CODEVALANCHE_ONBOARDING_DETECTED_CLI_IDS.flatMap((cliId) => {
    const row = providers.find((entry) =>
      isRecord(entry) && isRecord(entry.cli) && entry.cli.cliId === cliId)
    if (!isRecord(row) || !isRecord(row.cli)) return []
    const cli = row.cli
    const readiness = isRecord(row.effectiveReadiness) ? row.effectiveReadiness : null
    const state = readString(cli.state)
    const installed = state !== null && state !== "missing"
    return [{
      cliId,
      providerId: readString(row.providerId) ?? cliId,
      label: readString(cli.label) ?? readString(row.label) ?? cliId,
      version: readString(cli.detectedVersion),
      installed,
      ready: installed && state === "ready" && readiness?.status === "ready",
    }]
  })
}

function readHarnessRow(
  harness: (typeof CODEVALANCHE_ONBOARDING_HARNESS_PROVIDER_IDS)[number],
  providers: readonly unknown[],
): CodevalancheOnboardingHarnessEvidence {
  const row = providers.find((entry) =>
    isRecord(entry) && entry.providerId === harness.providerId)
  if (!isRecord(row)) {
    return {
      harnessId: harness.harnessId,
      label: harness.fallbackLabel,
      installed: false,
      version: null,
      signedIn: false,
      accountRef: null,
      connection: "not_installed",
      message: `${harness.fallbackLabel} does not appear in this machine's runtime inventory.`,
    }
  }

  const cli = isRecord(row.cli) ? row.cli : null
  const runtime = isRecord(row.runtime) ? row.runtime : null
  const readiness = isRecord(row.effectiveReadiness) ? row.effectiveReadiness : null
  // Installed is a CLI fact and signed-in is a runtime fact; they are read from
  // different places on purpose. A row whose CLI record is absent is not
  // installed, whatever its readiness happens to say.
  const installed = cli !== null && cli.state !== "missing"
  const signedIn = runtime?.status === "ready" || (runtime === null && readiness?.status === "ready")

  return {
    harnessId: harness.harnessId,
    label: readString(row.label) ?? harness.fallbackLabel,
    installed,
    version: readString(cli?.detectedVersion),
    signedIn: installed && signedIn,
    accountRef: readString(runtime?.accountRef),
    connection: readHarnessConnection({ installed, signedIn, readiness, runtime }),
    message: readString(runtime?.message)
      ?? readString(readiness?.message)
      ?? `${harness.fallbackLabel} reported no status.`,
  }
}

function readHarnessConnection(input: {
  readonly installed: boolean
  readonly signedIn: boolean
  readonly readiness: Record<string, unknown> | null
  readonly runtime: Record<string, unknown> | null
}): CodevalancheOnboardingHarnessConnection {
  if (!input.installed) return "not_installed"
  if (input.signedIn) return "ready"
  const status = readString(input.runtime?.status) ?? readString(input.readiness?.status)
  if (status === "not_signed_in" || status === "missing_secret") return "needs_auth"
  if (status === "unavailable" || status === "disabled" || status === "mode_excluded") return "unavailable"
  // An arm neither this build's vocabulary nor the legacy one names. `unknown`
  // never grants anything downstream, which is the only safe reading.
  return status ? "unknown" : "needs_auth"
}

// ---------------------------------------------------------------------------
// Local AI  ←  GET /api/codevalanche-desktop/local-ai  (+ the free-space probe)
// ---------------------------------------------------------------------------

export type CodevalancheOnboardingLocalAiSupplement = {
  /** Free bytes on the model store's volume, or null when unmeasured. */
  readonly freeDiskBytes: number | null
  readonly starterModelLabel: string | null
  readonly starterModelSizeBytes: number | null
  /** The catalog's RAM guidance for the starter (R3 F5, lot C · C2). */
  readonly starterModelMemory?: CodevalancheOnboardingStarterModelMemory | null
}

export function readCodevalancheOnboardingLocalAiEvidence(
  payload: unknown,
  supplement: CodevalancheOnboardingLocalAiSupplement,
): CodevalancheOnboardingLocalAiEvidence {
  // Carried only when present, so an older route's answer reads exactly as it did.
  const memory = supplement.starterModelMemory ? { starterModelMemory: supplement.starterModelMemory } : {}
  const base = {
    engineAvailable: false,
    installedModelCount: 0,
    starterModelLabel: supplement.starterModelLabel,
    starterModelSizeBytes: supplement.starterModelSizeBytes,
    ...memory,
    hardwareVerdict: null,
    hardwareReason: null,
    freeDiskBytes: supplement.freeDiskBytes,
    downloadStatus: null,
    downloadPercent: null,
  } as const

  if (!isRecord(payload)) {
    return { ...base, state: "failed", observedAt: null, error: "The Local AI route did not answer with a readable body." }
  }
  if (payload.ok === false) {
    return {
      ...base,
      state: "failed",
      observedAt: null,
      error: readString(payload.error) ?? "The Local AI route refused.",
    }
  }

  const status = isRecord(payload.status) ? payload.status : null
  const listedModels = Array.isArray(status?.installedModels) ? status.installedModels : []
  // Lot C · C2: an installed model the engine would refuse to start on this
  // computer is not a way to build here, so the walk does not count it (it
  // said "Installed" over a Start that could only fail). The route's own
  // answer, carried through like `starterLaunch`; an older route lists none.
  const withheldTags = readWithheldInstalledTags(payload.installedLaunch)
  const installedModels = listedModels.filter((model) =>
    !(isRecord(model) && typeof model.name === "string" && withheldTags.has(model.name)))
  // The canonical first-run step, carried through rather than recomputed. Its
  // hardware verdict is a Rust admission receipt; re-deriving it here would be
  // a second answer to a question that already has an authority.
  const firstRun = isRecord(payload.firstRun) ? payload.firstRun : null
  const progress = isRecord(firstRun?.progress) ? firstRun.progress : null
  // Lot C · C2: the route's own answer to "would the engine start the starter
  // here", carried through like the hardware verdict — never recomputed.
  const starterLaunch = readStarterLaunch(isRecord(firstRun?.starterLaunch) ? firstRun.starterLaunch.qualification : null)
  const starter = readOfferedStarter(isRecord(firstRun?.starterLaunch) ? firstRun.starterLaunch.modelId : null)

  return {
    state: "read",
    observedAt: readString(payload.observedAt),
    error: null,
    engineAvailable: status?.available === true,
    installedModelCount: installedModels.length,
    installedModelNames: installedModels.flatMap(model => isRecord(model) && typeof model.name === "string" ? [model.name] : []),
    starterModelLabel: supplement.starterModelLabel,
    starterModelSizeBytes: supplement.starterModelSizeBytes,
    ...memory,
    ...starter,
    ...(starterLaunch ? { starterLaunch } : {}),
    hardwareVerdict: readHardwareVerdict(firstRun?.hardwareVerdict),
    hardwareReason: readString(firstRun?.hardwareReason),
    freeDiskBytes: supplement.freeDiskBytes,
    downloadStatus: readDownloadStatus(progress?.status),
    downloadPercent: readNumber(progress?.percent),
  }
}

function readWithheldInstalledTags(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) return new Set()
  const tags = new Set<string>()
  for (const entry of value) {
    if (isRecord(entry) && entry.qualification === "not_admitted" && typeof entry.tag === "string") {
      tags.add(entry.tag)
    }
  }
  return tags
}

/**
 * The route picks the starter for this computer (the large one, or the small
 * one an ordinary laptop fits). Its catalog row states what the walk shows, so
 * the name, the size and the download are always the same model.
 */
function readOfferedStarter(modelId: unknown) {
  const model = typeof modelId === "string" ? findCodevalancheDesktopLocalAiCatalogModel(modelId) : null
  if (!model?.gguf) return {}
  return {
    starterModelId: model.modelId,
    starterModelLabel: model.label,
    starterModelSizeBytes: model.gguf.sizeBytes,
    starterModelMemory: parseCodevalancheDesktopLocalAiMemoryGuidance(model.hardwareLabel),
  }
}

function readStarterLaunch(value: unknown): CodevalancheOnboardingLocalAiEvidence["starterLaunch"] {
  return value === "admitted" || value === "not_admitted" || value === "unverified" || value === "not_required"
    ? value
    : null
}

function readHardwareVerdict(value: unknown): CodevalancheOnboardingLocalAiEvidence["hardwareVerdict"] {
  return value === "runnable" || value === "unverified" || value === "insufficient" ? value : null
}

function readDownloadStatus(value: unknown): CodevalancheOnboardingLocalAiEvidence["downloadStatus"] {
  return value === "queued" || value === "running" || value === "paused" || value === "failed"
    ? value
    : null
}

// ---------------------------------------------------------------------------
// Project  ←  the Studio's own workspace list
// ---------------------------------------------------------------------------

export function readCodevalancheOnboardingProjectEvidence(input: {
  readonly workspaces: readonly {
    readonly id: string
    readonly name?: string
    readonly rootDir?: string
    readonly reservedRole?: string | null
    readonly gitManagement?: string
    readonly slug?: string
  }[]
  readonly selectedWorkspaceId: string | null
  readonly observedAt: string | null
}): CodevalancheOnboardingProjectEvidence {
  // Codevalanche's own task storage is not a project (R3 F1). On a first run
  // the shell redirects into the reserved Tasks home, and reading that as "a
  // project is open" ticked the Project slide with a folder nobody chose and
  // handed the first task Codevalanche's own storage to "explain".
  const projects = input.workspaces.filter((workspace) => !isCodevalancheOnboardingAppOwnedWorkspace(workspace))
  const selected = input.selectedWorkspaceId
    ? projects.find((workspace) => workspace.id === input.selectedWorkspaceId) ?? null
    : null
  return {
    state: "read",
    observedAt: input.observedAt,
    error: null,
    workspaceCount: projects.length,
    selectedName: selected?.name?.trim() || null,
    // The path, not the name. "Open: Site" tells the user nothing about which
    // Site; the folder an agent may write to deserves to be shown in full.
    selectedPath: selected?.rootDir?.trim() || null,
  }
}

// ---------------------------------------------------------------------------
// First task  ←  GET /api/codevalanche/workspaces/:id/ai-review-decisions
// ---------------------------------------------------------------------------

export function readCodevalancheOnboardingFirstTaskEvidence(
  payload: unknown,
  supplement: { readonly changedFileCount: number; readonly observedAt: string | null },
): CodevalancheOnboardingFirstTaskEvidence {
  const base = {
    reviewDecisionCount: 0,
    latestDecisionPath: null,
    latestDecision: null,
    changedFileCount: Math.max(0, Math.trunc(supplement.changedFileCount)),
  } as const

  if (!isRecord(payload) || payload.ok === false) {
    return {
      ...base,
      state: "failed",
      observedAt: null,
      error: isRecord(payload)
        ? readString(payload.error) ?? "The review ledger refused."
        : "The review ledger did not answer with a readable body.",
    }
  }
  // Earlier evidence snapshots contained the list without an ok flag.
  const page = reviewWire.Ledger.partial({ ok: true }).safeParse(payload).data
  const decisions = page?.decisions.filter(isRecord) ?? []
  const latest = decisions[decisions.length - 1] ?? null

  return {
    state: "read",
    observedAt: supplement.observedAt,
    error: null,
    reviewDecisionCount: decisions.length,
    latestDecisionPath: readString(latest?.path),
    latestDecision: latest?.decision === "accepted" || latest?.decision === "rejected"
      ? latest.decision
      : null,
    changedFileCount: base.changedFileCount,
  }
}

/**
 * How many conversations have had a task run, from the projects' own
 * conversation lists (`GET /api/codevalanche/workspaces/:id/conversations`).
 * A conversation counts when it records a run. A list that could not be read
 * is not a zero: null when a list was unreadable and no other shows a run, so
 * the check says that it could not read rather than "no task yet".
 */
export function readCodevalancheOnboardingRunConversationCount(
  payloads: readonly unknown[],
): number | null {
  let readable = 0
  let count = 0
  for (const payload of payloads) {
    if (!isRecord(payload) || payload.ok === false || !Array.isArray(payload.conversations)) continue
    readable += 1
    for (const conversation of payload.conversations) {
      if (isRecord(conversation) && readString(conversation.lastRunId)) count += 1
    }
  }
  return readable === 0 || (count === 0 && readable < payloads.length) ? null : count
}

// ---------------------------------------------------------------------------
// Companion  ←  window.codevalancheDesktop.mobileBridge
// ---------------------------------------------------------------------------

export type CodevalancheOnboardingCompanionReading = {
  readonly state: unknown
  readonly devices: readonly unknown[]
}

/**
 * `null` means the host exposes no mobile bridge at all — a browser tab, or a
 * desktop build without the capability. That is `supported: false` with a
 * reason, NOT an error and NOT a QR code drawn over nothing. It is the single
 * most important honesty in this feature: a pairing screen that renders a code
 * no phone can use is worse than a sentence saying pairing is not available.
 */
export function readCodevalancheOnboardingCompanionEvidence(
  reading: CodevalancheOnboardingCompanionReading | null,
  observedAt: string | null,
): CodevalancheOnboardingCompanionEvidence {
  if (!reading) {
    return {
      state: "read",
      observedAt,
      error: null,
      supported: false,
      accessEnabled: null,
      bridgeStatus: null,
      pairedDeviceCount: 0,
      unavailableReason:
        "This build does not expose Codevalanche's local pairing bridge, so there is nothing for a phone to pair with. Nothing else in Codevalanche depends on it.",
    }
  }
  const state = isRecord(reading.state) ? reading.state : null
  const devices = reading.devices.filter(isRecord)
  return {
    state: "read",
    observedAt,
    error: null,
    supported: true,
    accessEnabled: typeof state?.accessEnabled === "boolean" ? state.accessEnabled : null,
    bridgeStatus: readString(state?.status),
    // The device LIST is the count, not the bridge's own `deviceCount`: the
    // list is what the user will see revoke buttons for, and a count that
    // disagrees with the list is a count nobody can act on.
    pairedDeviceCount: devices.length,
    unavailableReason: null,
  }
}

// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}
