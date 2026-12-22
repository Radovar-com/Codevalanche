/**
 * CAN THE SELECTED MODEL ACTUALLY RUN, AND IF NOT, WHY.
 *
 * Audit 2026-09-11 §2.6 / #2 / #13 / #16 measured the hole this closes. The
 * composer's readiness test was `Boolean(selectedChatModel)` — a null check —
 * so a row the host published with a runnable CONNECTION but no executable
 * binding (four of twenty-one rows on the reference system) looked selectable,
 * and Send answered "Select an exact account, native harness, and model" for a
 * model the user had just selected. Meanwhile the two helpers that can name the
 * real cause had no production reader at all:
 * `buildCodevalancheDesktopSelectedModelUnavailableMessage` (no call site) and
 * `describeCodevalancheProviderConnectionStatus` (one, in a zai-plan branch).
 *
 * This module is the one answer both the composer and the picker row read. It
 * is deliberately PURE and provider-agnostic: the rule is "an exact binding
 * this machine can execute", never a list of driver ids, so a family bound
 * tomorrow needs no edit here.
 *
 * POSITIVE EVIDENCE ONLY. A refusal Codevalanche cannot explain is the shape
 * that makes a working install look broken, so every non-runnable verdict
 * carries a reason and nothing else refuses. That is also why a row the host
 * has said nothing about — the web list, a static placeholder, the bootstrap
 * window before the executability projection lands — stays runnable here and
 * meets the run route's own authority as it always did.
 */

import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import { isCodevalancheStudioModelHarnessExecutable } from "./codevalancheStudioModelPickerCatalog.ts"
import { getCodevalancheStudioModelDriverId } from "./codevalancheStudioModelPickerGroups.ts"
import { buildCodevalancheDesktopSelectedModelUnavailableMessage } from "./codevalancheStudioModelUnavailableMessage.ts"
import {
  findCodevalancheHarness,
  listBlockedCodevalancheHarnessCombinationsForDriver,
} from "../../../lib/ai/codevalancheHarnessRegistry.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../lib/ai/codevalancheProviderConnections.ts"
import { describeCodevalancheProviderConnectionStatus } from "../../../lib/ai/codevalancheProviderConnectionStatus.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/** The Settings destination that can actually repair this reason. */
export type CodevalancheStudioComposerModelFix = "providers" | "localAi"

export type CodevalancheStudioComposerModelReason = {
  /** Codevalanche's own copy, kept as a key until the render boundary. */
  readonly message: CodevalancheStudioMessage
  /**
   * The exact sentence the provider (or the desktop model projection) already
   * publishes, carried verbatim the way transcript bytes are. Null when the
   * evidence named no sentence.
   */
  readonly detail: string | null
  readonly fix: CodevalancheStudioComposerModelFix | null
}

export type CodevalancheStudioComposerModelReadiness = {
  readonly runnable: boolean
  /** Null when runnable, and null when nothing at all is selected yet. */
  readonly reason: CodevalancheStudioComposerModelReason | null
}

const NOTHING_SELECTED: CodevalancheStudioComposerModelReadiness = { runnable: false, reason: null }
const RUNNABLE: CodevalancheStudioComposerModelReadiness = { runnable: true, reason: null }

/**
 * Connection arms that are a DECISION about this provider. `checking` and
 * `stale` are the absence of a verdict, not a verdict of absence: refusing on
 * them would turn every probe still in flight into a dead composer.
 */
const DECIDED_NON_RUNNABLE_CONNECTION_KINDS: ReadonlySet<string> = new Set([
  "needs-auth",
  "needs-scope",
  "not-installed",
  "disabled",
  "unavailable",
  "unknown-driver",
])

/** Provider statuses that are themselves the refusal, whatever the binding says. */
const NON_RUNNABLE_PROVIDER_STATUS_KEYS: Readonly<
  Record<string, CodevalancheStudioMessage["key"]>
> = {
  missing_secret: "studio.composer.modelReason.missingCredentials",
  not_signed_in: "studio.composer.modelReason.notSignedIn",
  mode_excluded: "studio.composer.modelReason.modeExcluded",
  disabled: "studio.composer.modelReason.disabled",
}

export function resolveCodevalancheStudioComposerModelReadiness(input: {
  readonly option: CodevalancheChatModelOption | null | undefined
  readonly connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): CodevalancheStudioComposerModelReadiness {
  const option = input.option
  if (!option) return NOTHING_SELECTED

  const driverId = option.modelChoice?.driverId ?? getCodevalancheStudioModelDriverId(option) ?? null
  const fix = driverId && isCodevalancheDesktopLocalAiProvider(driverId) ? "localAi" : "providers"

  // 1. The provider's own verdict, when the host published one. It is the most
  //    specific evidence there is: it comes from the credential and the probe,
  //    not from what the catalog happens to have mapped.
  const connection = driverId
    ? (input.connections ?? []).find((entry) => entry.driverId === driverId) ?? null
    : null
  if (connection && DECIDED_NON_RUNNABLE_CONNECTION_KINDS.has(connection.status.kind)) {
    return {
      runnable: false,
      reason: {
        message: {
          key: connection.status.kind === "needs-auth" && connection.status.found === "this-computer"
            ? "studio.composer.modelReason.foundOnComputer"
            : connectionReasonKey(connection.status.kind),
          values: { model: option.label },
        },
        detail: describeCodevalancheProviderConnectionStatus(connection.status),
        fix,
      },
    }
  }

  // 2. The status the models projection stamped on the row itself.
  const providerStatusKey = option.providerStatus
    ? NON_RUNNABLE_PROVIDER_STATUS_KEYS[option.providerStatus] ?? null
    : null
  if (providerStatusKey) {
    return {
      runnable: false,
      reason: {
        message: { key: providerStatusKey, values: { model: option.label } },
        // The one sentence that already spelled all four of these out and had
        // no reader in the product (#16). It reaches a user here.
        detail: buildCodevalancheDesktopSelectedModelUnavailableMessage(option, option.id),
        fix,
      },
    }
  }

  // 2b. Lot D · D2: an installed local model this computer's engine would
  //     refuse to start (the host's answer, the rule Settings › Local Models
  //     applies). Named before the binding: the harness is not the problem.
  if (option.localLaunch === "not_admitted") {
    return {
      runnable: false,
      reason: {
        message: { key: "studio.composer.modelReason.cannotStartHere", values: { model: option.label } },
        detail: null,
        fix: "localAi",
      },
    }
  }

  // 3. The exact binding. A row bound to a harness this machine cannot execute,
  //    and a row the host withdrew the binding from, are both refusals with a
  //    name; a row with no binding at all is only a refusal once the host has
  //    actually answered about harnesses for it.
  const harnessReason = resolveHarnessReason(option, driverId, fix)
  if (harnessReason) return { runnable: false, reason: harnessReason }

  return RUNNABLE
}

function connectionReasonKey(kind: string): CodevalancheStudioMessage["key"] {
  switch (kind) {
    case "needs-auth":
    case "needs-scope":
      return "studio.composer.modelReason.notSignedIn"
    case "not-installed":
      return "studio.composer.modelReason.noNativeHarness"
    case "disabled":
      return "studio.composer.modelReason.disabled"
    default:
      return "studio.composer.modelReason.missingCredentials"
  }
}

function resolveHarnessReason(
  option: CodevalancheChatModelOption,
  driverId: string | null,
  fix: CodevalancheStudioComposerModelFix,
): CodevalancheStudioComposerModelReason | null {
  const availability = option.harnessAvailability
  if (option.harnessBindingUnavailable !== true && !option.modelChoice) {
    // FIELD PRESENCE IS THE DISCRIMINATOR. The desktop projection attaches
    // `harnessAvailability` to every row it publishes, empty list included; a
    // row without the field at all is one no host has spoken about (the web
    // list, a static placeholder, the bootstrap window) and must keep today's
    // behaviour rather than meet a refusal Codevalanche cannot explain.
    if (!availability) return null
    // The registry already says WHY a driver reaches no harness, per driver,
    // with a sentence. `integration_blocked` is a statement; an empty list is a
    // shrug — and the shrug is what the user met at Send.
    const blocked = driverId
      ? listBlockedCodevalancheHarnessCombinationsForDriver(driverId)[0] ?? null
      : null
    if (blocked) {
      return {
        message: {
          key: "studio.composer.modelReason.noNativeHarness",
          values: { model: option.label },
        },
        detail: blocked.detail,
        fix,
      }
    }
    if (availability.length === 0) {
      return {
        message: {
          key: "studio.composer.modelReason.noNativeHarness",
          values: { model: option.label },
        },
        detail: null,
        fix,
      }
    }
  }
  if (option.modelChoice && isCodevalancheStudioModelHarnessExecutable(option)) return null

  // The exact harness the binding named — or, for a withdrawn binding, whatever
  // the host listed for this row — with the host's own subtraction reason.
  const boundHarnessId = option.modelChoice?.harnessId ?? availability?.[0]?.harnessId ?? null
  const entry = boundHarnessId
    ? availability?.find((candidate) => candidate.harnessId === boundHarnessId) ?? null
    : null
  const harnessLabel = boundHarnessId
    ? findCodevalancheHarness(boundHarnessId)?.label ?? boundHarnessId
    : null
  if (!harnessLabel) {
    return {
      message: {
        key: "studio.composer.modelReason.noNativeHarness",
        values: { model: option.label },
      },
      detail: null,
      fix,
    }
  }
  // "The harness is not ready" would be a false sentence for a harness that is
  // installed, signed in and simply has never heard of this model (H49). The
  // true one is the one the product already publishes for a row no harness on
  // this computer can run, and it names the MODEL rather than the harness,
  // which is where the problem actually is.
  if (entry?.reason === "model_not_in_harness_catalog") {
    return {
      message: {
        key: "studio.composer.modelReason.noNativeHarness",
        values: { model: option.label },
      },
      detail: null,
      fix,
    }
  }
  // "It is not here" and "it is here and cannot run" are different sentences
  // and different fixes. The copy for both already existed for the start
  // screen's harness chips; this reads it rather than authoring a third.
  const notInstalled = entry === null || entry.reason === "absent" || entry.reason === "not_packaged"
  return {
    message: {
      key: notInstalled ? "studio.core.harnessNotInstalledTitle" : "studio.core.harnessNotReadyTitle",
      values: { harness: harnessLabel },
    },
    detail: null,
    fix,
  }
}

/**
 * THE TERMINAL DEFAULT (audit §5.2 point 4).
 *
 * Claude Code's precedence chain ends in a model, never in "none": session >
 * flag > env > settings > env default > account default. Codevalanche's chain
 * ended at `app`, and the owner's Guest tenant has `lastModelPreference: null`,
 * so a fully connected machine opened on "Select model".
 *
 * This is the last rung and only the last rung: it is consulted when the three
 * recorded tiers said nothing, and it answers with the first row that can
 * ACTUALLY run — the served order already carries the user's provider order, so
 * "first connected provider" needs no second ranking here. A row that cannot
 * run is never a default, which is the same rule item 1 enforces at submit.
 */
export function resolveCodevalancheStudioDefaultRunnableModelId(input: {
  readonly options: readonly CodevalancheChatModelOption[]
  readonly connections?: readonly CodevalancheProviderConnectionEntry[] | null
  /** The host's own default, tried first when it names a runnable row. */
  readonly preferredModelId?: string | null
}): string | null {
  // Stricter than the submit gate on purpose. The gate refuses only what it can
  // explain, so a row the host has said nothing about still reaches the run
  // route; CHOOSING one on the user's behalf needs the opposite standard —
  // positive evidence that it runs. `auto` is the row this excludes today: it
  // carries no exact binding and the run route would refuse it.
  // A stored-only row (a retired selection kept so old conversations still
  // launch) is never chosen on anyone's behalf.
  const isRunnable = (option: CodevalancheChatModelOption) =>
    option.storedOnly !== true
    && isCodevalancheStudioModelHarnessExecutable(option)
      && resolveCodevalancheStudioComposerModelReadiness({ option, connections: input.connections }).runnable
  const preferredId = input.preferredModelId?.trim()
  if (preferredId) {
    const preferred = input.options.find((option) => option.id === preferredId)
    if (preferred && isRunnable(preferred)) return preferred.id
  }
  return input.options.find((option) => isRunnable(option))?.id ?? null
}
