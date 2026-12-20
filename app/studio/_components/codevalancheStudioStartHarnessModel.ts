import {
  findCodevalancheHarness,
  listPackagedSelectableCodevalancheHarnessesForDriver,
  resolveCodevalancheHarnessForCliId,
  type CodevalancheHarnessId,
} from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import {
  projectCodevalancheHarnessMinimumCliVersion,
} from "../../../lib/ai/codevalancheHarnessModelMinimumCliVersion.ts"
// TYPE ONLY. The chip carries localization keys, never sentences, so this
// module stays free of the React-bound localization runtime while its copy
// lives in the Studio bundles with en and ro.
import type { CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type {
  CodevalancheDesktopCliId,
  CodevalancheDesktopCliQualificationState,
} from "../../../lib/desktop/codevalancheDesktopCliQualification.ts"
import type {
  CodevalancheDesktopRuntimeInventory,
  CodevalancheDesktopRuntimeInventoryProvider,
} from "../../../lib/desktop/codevalancheDesktopRuntimeInventory.ts"

/**
 * What the start screen's composer may preselect, read from evidence Codevalanche
 * already has.
 *
 * The Rust discovery authority (`desktop/native/rust/codevalanche-cli-discovery`)
 * finds the installed CLIs — with a login-shell PATH probe on darwin, because a
 * macOS GUI app inherits no shell PATH and would otherwise never see
 * `~/.local/bin` — and the runtime inventory composes that with provider
 * settings. This module only PROJECTS that evidence onto one question: which
 * harness would the first message run through. It qualifies nothing itself and
 * relaxes nothing; a CLI that discovery calls unusable stays unusable here.
 */
export type CodevalancheStudioStartHarness = {
  readonly providerId: string
  readonly cliId: CodevalancheDesktopCliId
  readonly harnessId: CodevalancheHarnessId | null
  /** The CLI's own name, e.g. "Claude Code CLI". */
  readonly label: string
  /** The exact version discovery probed, when it probed one. */
  readonly detectedVersion: string | null
  readonly executablePath: string | null
  readonly state: CodevalancheDesktopCliQualificationState
}

/**
 * A connection that is not a signed-in CLI of its own — an API key, a local
 * model — but that a CLI on this computer can run (R3 F7). An OpenAI key runs
 * through the Codex that ships with Codevalanche; the start screen used to
 * count only signed-in CLIs, so that person was sent to Settings on Send.
 */
export type CodevalancheStudioStartConnection = {
  readonly providerId: string
  /** The provider's own name, quoted. */
  readonly label: string
  /** The CLI that would run it. */
  readonly harnessId: CodevalancheHarnessId
}

export type CodevalancheStudioStartHarnessSelection =
  /** The inventory has not answered yet. Claim nothing until it does. */
  | { readonly state: "unknown" }
  | {
    readonly state: "detected"
    readonly selected: CodevalancheStudioStartHarness
    readonly candidates: readonly CodevalancheStudioStartHarness[]
    /**
     * CLIs on disk that are not ready for their OWN account (signed out, a
     * provider turned off). Q79 (lot D · D2): the picker's harness chips read
     * them, because a signed-out Claude Code still runs a local model.
     */
    readonly found?: readonly CodevalancheStudioStartHarness[]
  }
  /**
   * No signed-in CLI, but a key or a local model that an installed CLI can
   * run. The first message can run; the harness picker still reads `found`.
   */
  | {
    readonly state: "connection"
    readonly selected: CodevalancheStudioStartConnection
    readonly found: readonly CodevalancheStudioStartHarness[]
  }
  /**
   * No harness can run a message. `found` carries CLIs that exist on disk but
   * are not usable (unsigned-in, unsupported version), because "installed but
   * not signed in" and "not installed at all" need different sentences.
   */
  | { readonly state: "none"; readonly found: readonly CodevalancheStudioStartHarness[] }

function toStartHarness(
  provider: CodevalancheDesktopRuntimeInventoryProvider,
): CodevalancheStudioStartHarness | null {
  const cli = provider.cli
  if (!cli) return null
  return {
    providerId: provider.providerId,
    cliId: cli.cliId,
    harnessId: resolveCodevalancheHarnessForCliId(cli.cliId)?.id ?? null,
    label: cli.label,
    detectedVersion: cli.detectedVersion,
    executablePath: cli.executablePath,
    state: cli.state,
  }
}

/**
 * Picks the harness the first message would run through.
 *
 * Both halves must agree: the CLI itself has to qualify as `ready` AND its
 * provider's composed readiness has to be `ready`. A CLI that is installed and
 * signed in but whose provider the owner disabled in Settings is not a thing
 * Codevalanche may quietly run, so it is a candidate the picker can offer and never
 * the preselected one.
 *
 * Order is the inventory's own provider order, so the start screen preselects
 * the same harness Settings lists first rather than a second opinion.
 */
export function selectCodevalancheStudioStartHarness(input: {
  readonly inventory: CodevalancheDesktopRuntimeInventory | null
  readonly loaded: boolean
}): CodevalancheStudioStartHarnessSelection {
  if (!input.loaded) return { state: "unknown" }
  const harnesses = (input.inventory?.providers ?? []).flatMap((provider) => {
    const harness = toStartHarness(provider)
    if (!harness) return []
    const ready = harness.state === "ready" && provider.effectiveReadiness.status === "ready"
    return [{ harness, ready }]
  })

  const ready = harnesses.filter((entry) => entry.ready).map((entry) => entry.harness)
  const first = ready[0]
  if (first) {
    const present = harnesses
      .filter((entry) => !entry.ready && entry.harness.state !== "missing")
      .map((entry) => entry.harness)
    return { state: "detected", selected: first, candidates: ready, found: present }
  }

  const found = harnesses
    .filter((entry) => entry.harness.state !== "missing")
    .map((entry) => entry.harness)
  const connection = selectCodevalancheStudioStartConnection(input.inventory?.providers ?? [])
  if (connection) return { state: "connection", selected: connection, found }
  return { state: "none", found }
}

/**
 * The CLI qualification states in which a CLI can run somebody else's
 * credential. `auth_required` is the point: the bundled Codex with nobody
 * signed in to ChatGPT still runs an OpenAI key.
 */
const CLI_STATES_THAT_CAN_RUN_A_CONNECTION: ReadonlySet<string> = new Set(["ready", "installed", "auth_required"])

/**
 * The first provider without a CLI of its own whose readiness is `ready` AND
 * that a CLI present on this computer is declared to run — the registry's own
 * answer, the same one the model picker and the run route use. Inventory order,
 * so the start screen names what Settings lists first.
 */
function selectCodevalancheStudioStartConnection(
  providers: readonly CodevalancheDesktopRuntimeInventoryProvider[],
): CodevalancheStudioStartConnection | null {
  const usableCliIds = new Set(providers.flatMap((provider) =>
    provider.cli && CLI_STATES_THAT_CAN_RUN_A_CONNECTION.has(provider.cli.state) ? [provider.cli.cliId] : []))
  for (const provider of providers) {
    if (provider.cli || provider.effectiveReadiness.status !== "ready") continue
    const harnessId = listPackagedSelectableCodevalancheHarnessesForDriver(provider.providerId).find((candidate) => {
      const cliId = findCodevalancheHarness(candidate)?.version.cliId
      return Boolean(cliId && usableCliIds.has(cliId))
    })
    if (harnessId) return { providerId: provider.providerId, label: provider.label, harnessId }
  }
  return null
}

export type CodevalancheStudioStartHarnessDescription = {
  /** What the composer's harness chip reads. */
  readonly label: string
  /** One sentence under it; never a guess about why. */
  readonly detail: string
  /** True when sending would run something rather than open the connect flow. */
  readonly canSend: boolean
}

/** The start screen's translator: the Studio bundles, key in, sentence out. */
export type CodevalancheStudioStartHarnessTranslate = (
  key: CodevalancheStudioMessage["key"],
  values?: Record<string, string | number>,
) => string

/**
 * The sentence the start screen shows, in the user's language.
 *
 * WHAT CHANGED (R3 F7, 25 Sep 2026). The "nothing detected" sentence used to
 * say Codevalanche "ships no local engine on macOS" — on every platform,
 * including the Windows build that does ship one — and to name only Claude
 * Code and Codex. It now says what is true everywhere: nothing on this
 * computer can run the request yet, and where to connect something. The
 * product names and versions stay quoted; the words around them translate.
 */
export function describeCodevalancheStudioStartHarness(
  selection: CodevalancheStudioStartHarnessSelection,
  translate: CodevalancheStudioStartHarnessTranslate,
): CodevalancheStudioStartHarnessDescription {
  if (selection.state === "unknown") {
    return { label: translate("studio.start.harness.checking"), detail: "", canSend: false }
  }
  if (selection.state === "detected") {
    const { selected } = selection
    return {
      label: selected.detectedVersion
        ? `${selected.label} ${selected.detectedVersion}`
        : selected.label,
      detail: "",
      canSend: true,
    }
  }
  if (selection.state === "connection") {
    return { label: selection.selected.label, detail: "", canSend: true }
  }
  const found = selection.found[0]
  if (found) {
    return {
      label: translate("studio.start.harness.notReady", { name: found.label }),
      detail: translate("studio.start.harness.notReadyDetail", { name: found.label }),
      canSend: false,
    }
  }
  return {
    label: translate("studio.start.harness.none"),
    detail: translate("studio.start.harness.noneDetail"),
    canSend: false,
  }
}


/**
 * What the composer's harness picker may say about a harness.
 *
 * `null` for a harness the inventory has not spoken about, which the picker
 * renders as nothing at all. Silence and "not installed" are different claims,
 * and only one of them is true before the inventory answers.
 */
export type CodevalancheStudioHarnessAvailability = {
  readonly harnessId: CodevalancheHarnessId
  /** True only when a first message would actually run through it. */
  readonly ready: boolean
  readonly label: string
  readonly detectedVersion: string | null
  readonly state: CodevalancheDesktopCliQualificationState
  /**
   * The providers whose OWN account this CLI signs in to, as the inventory
   * attaches it (`anthropic-cli` for Claude Code, `codex` for Codex). `ready`
   * answers for those. A model of any other driver (a local model, an API key)
   * runs through the CLI without that sign-in (Q79, lot D · D2). Absent on a
   * projection that did not say, which keeps the older reading.
   */
  readonly ownProviderIds?: readonly string[]
}

/**
 * Projects the SAME selection the start screen reads onto harness id.
 *
 * The installed-harness truth used to exist only on the start screen, which the
 * native workflow redirect walks past on every normal launch — so the surface a
 * user actually chooses a harness in, the composer's picker, offered rows with
 * no way to tell an installed agent from one that is not there. Both now read
 * this one projection, so they cannot disagree.
 *
 * Nothing is qualified here that was not qualified upstream: `ready` is exactly
 * the `detected` arm's candidate set, and a CLI discovery called unusable stays
 * unusable.
 */
export function listCodevalancheStudioHarnessAvailability(
  selection: CodevalancheStudioStartHarnessSelection,
): ReadonlyMap<CodevalancheHarnessId, CodevalancheStudioHarnessAvailability> {
  const byHarness = new Map<CodevalancheHarnessId, CodevalancheStudioHarnessAvailability>()
  if (selection.state === "unknown") return byHarness

  const record = (harness: CodevalancheStudioStartHarness, ready: boolean): void => {
    if (!harness.harnessId) return
    const existing = byHarness.get(harness.harnessId)
    const ownProviderIds = [...new Set([...(existing?.ownProviderIds ?? []), harness.providerId])]
    // A harness reachable through more than one provider is available if any
    // one of them is ready. Downgrading it would be a claim the evidence does
    // not support.
    if (existing?.ready) {
      byHarness.set(harness.harnessId, { ...existing, ownProviderIds })
      return
    }
    byHarness.set(harness.harnessId, {
      harnessId: harness.harnessId,
      ready,
      label: harness.label,
      detectedVersion: harness.detectedVersion,
      state: harness.state,
      ownProviderIds,
    })
  }

  if (selection.state === "detected") {
    for (const harness of selection.candidates) record(harness, true)
    // Q79 (lot D · D2): the CLIs that are there but not signed in are named
    // too, so a local model's chip can say what the inventory found.
    for (const harness of selection.found ?? []) record(harness, false)
    return byHarness
  }
  for (const harness of selection.found) record(harness, false)
  return byHarness
}

/**
 * Q79 (lot D · D2): does this CLI run THIS model without its own sign-in?
 *
 * `ready` answers for the CLI's own account. A local model runs through Claude
 * Code in an isolated home with the engine's key and no Claude session
 * (`lib/desktop/local-models/claudeCliLocalEngineHome.ts`), and an OpenAI key runs through
 * the bundled Codex with nobody signed in to ChatGPT, so for any model whose
 * driver is not one of the CLI's own providers, a CLI that is present and can
 * run somebody else's credential (the same states the start screen counts) is
 * as good as ready. Silent when the model's driver or the CLI's providers are
 * unknown: the chip then reads exactly as before.
 */
function runsModelWithoutOwnSignIn(
  entry: CodevalancheStudioHarnessAvailability,
  model: { readonly driverId?: string | null } | null | undefined,
): boolean {
  const driverId = model?.driverId ?? null
  if (!driverId || !entry.ownProviderIds || entry.ownProviderIds.length === 0) return false
  if (!CLI_STATES_THAT_CAN_RUN_A_CONNECTION.has(entry.state)) return false
  return !entry.ownProviderIds.includes(driverId)
}

export type CodevalancheStudioHarnessAvailabilityChip = {
  /** A localization key plus its values. Never a sentence: see the import note. */
  readonly label: CodevalancheStudioMessage
  readonly title: CodevalancheStudioMessage
  readonly tone: "ready" | "attention"
  /**
   * Set ONLY when an INSTALLED harness is not new enough for the model beside
   * it (or its version could not be read against a declared minimum). The
   * picker renders those on the model row itself, because a model with a single
   * harness renders no chip group to carry them and the shortfall would
   * otherwise reach nobody. `null` for every other chip, including
   * "Not installed", which is not a version fact.
   */
  readonly shortfall: "too_old" | "version_unreadable" | null
}

function chipMessage(
  key: CodevalancheStudioMessage["key"],
  values?: Record<string, string>,
): CodevalancheStudioMessage {
  return values ? { key, values } : { key }
}

/**
 * The chip a harness wears in the picker, or `null` for say-nothing.
 *
 * Deliberately silent for a harness the inventory never mentioned: a row that
 * claimed "Not installed" on an unanswered inventory would be a guess, and the
 * picker offering a harness is not itself evidence about the machine.
 */
export function describeCodevalancheStudioHarnessAvailability(
  availability: ReadonlyMap<CodevalancheHarnessId, CodevalancheStudioHarnessAvailability> | null,
  harnessId: string | null | undefined,
  /**
   * The model this chip is offered FOR. Optional so every existing call site
   * keeps its exact behaviour; supplying it turns on the per-model minimum
   * gate, which is the only thing that can tell an "Installed 0.9.0" chip that
   * THIS model needs a newer CLI. Without it the chip is unchanged. Its
   * `driverId` (Q79) tells whether the model runs on the CLI's own account.
   */
  model?: { readonly id: string; readonly label: string; readonly driverId?: string | null } | null,
): CodevalancheStudioHarnessAvailabilityChip | null {
  if (!availability || !harnessId) return null
  const entry = availability.get(harnessId as CodevalancheHarnessId)
  if (!entry) return null
  if (entry.ready || runsModelWithoutOwnSignIn(entry, model)) {
    // An INSTALLED harness can still be too old for the model beside it. That
    // is a different fact from "not installed", it is knowable before the run,
    // and it used to surface only as a failed turn. The gate says nothing at
    // all when no authority for a minimum exists (see
    // codevalancheHarnessModelMinimumCliVersion.ts), so a chip with no declared
    // requirement reads exactly as it did before.
    const verdict = model
      ? projectCodevalancheHarnessMinimumCliVersion({
        harnessId,
        modelId: model.id,
        detectedVersion: entry.detectedVersion,
      })
      : { kind: "not_asserted" as const }
    if (model && verdict.kind === "unsatisfied") {
      return {
        label: chipMessage("studio.core.harnessUpdateNeededVersion", { version: verdict.detectedVersion }),
        title: chipMessage("studio.core.harnessUpdateNeededTitle", {
          model: model.label,
          harness: entry.label,
          required: verdict.requirement.minimumVersion,
          detected: verdict.detectedVersion,
        }),
        tone: "attention",
        shortfall: "too_old",
      }
    }
    // "I could not read your version" is NOT "your version is too old", and it
    // must not wear the same label: the user has nothing to fix if the CLI is
    // already current.
    if (model && verdict.kind === "version_unreadable") {
      return {
        label: chipMessage("studio.core.harnessVersionUnknown"),
        title: chipMessage("studio.core.harnessVersionUnreadableTitle", {
          harness: entry.label,
          model: model.label,
          required: verdict.requirement.minimumVersion,
        }),
        tone: "attention",
        shortfall: "version_unreadable",
      }
    }
    return {
      label: entry.detectedVersion
        ? chipMessage("studio.core.harnessInstalledVersion", { version: entry.detectedVersion })
        : chipMessage("studio.core.harnessInstalled"),
      title: chipMessage("studio.core.harnessInstalledTitle", { harness: entry.label }),
      tone: "ready",
      shortfall: null,
    }
  }
  // "Found but not usable" and "not there at all" need different sentences; the
  // qualification state is what distinguishes them.
  return entry.state === "missing"
    ? {
      label: chipMessage("studio.core.harnessNotInstalled"),
      title: chipMessage("studio.core.harnessNotInstalledTitle", { harness: entry.label }),
      tone: "attention",
      shortfall: null,
    }
    : {
      label: chipMessage("studio.core.harnessNotReady"),
      title: chipMessage("studio.core.harnessNotReadyTitle", { harness: entry.label }),
      tone: "attention",
      shortfall: null,
    }
}
