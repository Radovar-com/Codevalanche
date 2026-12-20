import { createCodevalancheDesktopLocalAiErrorMessage } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { formatCodevalancheBytes as formatSharedBytes } from "../../../../lib/localization/codevalancheDisplayFormat.ts"
import type {
  CodevalancheDesktopLocalAiCompatibilityClient,
  CodevalancheDesktopLocalAiRuntimeClient,
} from "./CodevalancheDesktopSettingsLocalAiSection"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  type CodevalancheSettingsMessage,
} from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import {
  asCodevalancheSettingsTranslationKey,
  type CodevalancheSettingsTranslationKey,
} from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import type { CodevalancheDesktopLocalAiCatalogModel } from "../../../../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"

export type CodevalancheDesktopLocalAiRowRuntimeStatus = CodevalancheDesktopLocalAiRuntimeClient["status"]

/**
 * The ONE byte formatter every local-AI surface renders: decimal units (1000),
 * like every file and download size and like the catalog and publisher (owner
 * decision, 3 Oct 2026). Progress bars, speeds, availability sizes and the row's size chip all pass
 * through here, so a byte count can never be shown under two conventions at
 * once.
 */
export function formatCodevalancheDesktopLocalAiJobBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}

/** Compact HF-style counters for the Discover pane (2.0M, 33, 1.6K). */
export function formatCodevalancheDiscoverCount(value: number): string {
  const units = ["", "K", "M"]
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}${units[2]}`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}${units[1]}`
  return String(value)
}

/** Quant-row artifact size, GB-first the way the reference Download Options read. */
export function formatCodevalancheDiscoverBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  return formatSharedBytes(bytes, { base: 1000, wholeFromTen: true })
}

/**
 * The size the model row shows, resolved so the user always sees ONE number
 * formatted ONE way for the same artifact:
 *
 *  - the availability probe's byte count when it has answered — live upstream
 *    truth;
 *  - otherwise the catalog's recorded byte count through the same formatter,
 *    so the chip does not jump from a hand-written label to a differently-
 *    rounded probe figure a second later;
 *  - the hand-written `approximateSizeLabel` only for entries with no recorded
 *    byte count at all (engine pseudo-rows). That label is authored in SI
 *    units as independent redundancy for the catalog self-description gate —
 *    see CODEVALANCHE_DESKTOP_LOCAL_AI_SIZE_LABEL_UNITS — and is deliberately NOT
 *    the primary display.
 */
export function resolveCodevalancheDesktopLocalAiRowSizeLabel(
  model: { readonly approximateSizeLabel: string; readonly gguf?: { readonly sizeBytes: number } },
  availability: { readonly available: boolean; readonly sizeBytes: number } | null | undefined,
): string {
  if (availability?.available && availability.sizeBytes > 0) {
    return formatCodevalancheDesktopLocalAiJobBytes(availability.sizeBytes)
  }
  if (model.gguf && model.gguf.sizeBytes > 0) {
    return formatCodevalancheDesktopLocalAiJobBytes(model.gguf.sizeBytes)
  }
  return model.approximateSizeLabel
}

export function describeCodevalancheDesktopLocalAiInstallOffer(input: {
  readonly partialBytes: number
  readonly totalBytes: number
  readonly sizeLabel: string
  readonly translate?: typeof settingsT
}): string {
  const translate = input.translate ?? settingsT
  const remainingBytes = input.partialBytes > 0 && input.totalBytes > input.partialBytes
    ? input.totalBytes - input.partialBytes
    : 0
  if (input.partialBytes <= 0) {
    return translate("settings.localModels.installOffer", { size: input.sizeLabel })
  }
  if (remainingBytes <= 0) return translate("settings.common.resume")
  return translate("settings.localModels.resumeOffer", {
    count: remainingBytes,
    remaining: formatCodevalancheDesktopLocalAiJobBytes(remainingBytes),
  })
}

const CODEVALANCHE_LOCAL_AI_ROLE_PRESENTATION_KEYS = {
  coder: "settings.localModels.roles.coder",
  architect: "settings.localModels.roles.architect",
  quick: "settings.localModels.roles.quick",
  product: "settings.localModels.roles.product",
} as const

export function projectCodevalancheDesktopLocalAiCatalogPresentation(
  model: Pick<CodevalancheDesktopLocalAiCatalogModel, "id" | "role">,
  translate: typeof settingsT = settingsT,
): { readonly hardwareLabel: string; readonly contextLabel: string; readonly roleLabel: string } {
  const root = `settings.localModels.catalog.${model.id}`
  const roleKey = model.role === "fallback"
    ? asCodevalancheSettingsTranslationKey("settings.localModels.roles.fallback")
    : CODEVALANCHE_LOCAL_AI_ROLE_PRESENTATION_KEYS[model.role]
  return {
    hardwareLabel: translate(asCodevalancheSettingsTranslationKey(`${root}.hardware`)),
    contextLabel: translate(asCodevalancheSettingsTranslationKey(`${root}.context`)),
    roleLabel: translate(roleKey),
  }
}

// worker5, 20260903 — a judgement that never reached a real receipt (the
// hardware host was unreachable, or the model tag itself was unrecognized)
// is not more informative than the catalog's own static line, so that ONE
// case still falls back to it rather than showing a sentence that only says
// "unknown" in more words.
const CODEVALANCHE_LOCAL_AI_HARDWARE_JUDGEMENT_PLACEHOLDER_PATTERN =
  /did not return an admission receipt|does not recognise/

/**
 * The hardware line an installed model's row shows — worker5, 20260903.
 *
 * The catalog's static per-model text ("64GB RAM recommended") is blind to
 * the machine it renders on: a 64 GB RAM / 16 GB VRAM PC and an 8 GB laptop
 * read the IDENTICAL sentence regardless of whether the model actually fits.
 * The Rust hardware authority already computes a real, per-PC verdict for
 * every installed model — `compatibility.hardwareVerdict` /
 * `hardwareReason`, admitted via `runCodevalancheRustHardwareAdmission` and
 * carried on `buildCodevalancheDesktopLocalAiCompatibility`'s response — so
 * once that receipt exists this prefers it, real PC-specific text, over the
 * static catalog line. A placeholder judgement (no receipt reached at all)
 * is not more informative than the catalog line, so that case alone still
 * falls back to it.
 */
export function resolveCodevalancheDesktopLocalAiRowHardwareLabel(input: {
  readonly staticLabel: string
  readonly compatibility?: { readonly hardwareReason?: string } | null
}): string {
  const reason = input.compatibility?.hardwareReason?.trim()
  if (!reason || CODEVALANCHE_LOCAL_AI_HARDWARE_JUDGEMENT_PLACEHOLDER_PATTERN.test(reason)) {
    return input.staticLabel
  }
  return reason
}

export type CodevalancheDesktopLocalAiRowPrimaryControl = "start" | "unload" | "recover" | "restart"

export const CODEVALANCHE_LOCAL_RUNTIME_STATUS_LABEL_KEYS: Record<CodevalancheDesktopLocalAiRowRuntimeStatus, CodevalancheSettingsTranslationKey> = {
  installed_stopped: "settings.localModels.runtimeStatus.stopped",
  starting: "settings.localModels.runtimeStatus.starting",
  ready: "settings.localModels.runtimeStatus.ready",
  busy: "settings.localModels.runtimeStatus.busy",
  stopping: "settings.localModels.runtimeStatus.stopping",
  error: "settings.localModels.runtimeStatus.error",
  recovery_required: "settings.localModels.runtimeStatus.needsRecovery",
}

export type CodevalancheDesktopLocalAiRowRuntimeControls = {
  readonly status: CodevalancheDesktopLocalAiRowRuntimeStatus
  readonly statusLabel: string
  /** Which lifecycle button the row offers, if any. */
  readonly primaryControl: CodevalancheDesktopLocalAiRowPrimaryControl | null
  readonly primaryLabel: CodevalancheSettingsTranslationKey | null
  readonly primaryDisabled: boolean
  readonly primaryReason: CodevalancheSettingsMessage | null
  /** True while the runtime holds this model's weights in any way. */
  readonly runtimeHoldsModel: boolean
  /** Destructive file operations (Update / Remove) must wait for an unload. */
  readonly fileOperationsDisabled: boolean
  readonly fileOperationsReason: string | null
}

/**
 * The row's lifecycle decisions in one pure place: which control to show,
 * whether it is live, and why not when it isn't. The UI never invents a state —
 * it renders what the engine reported, and it disables destructive file
 * operations for exactly the states the engine itself refuses.
 */
export function resolveCodevalancheDesktopLocalAiRowRuntimeControls(input: {
  readonly installed: boolean
  readonly engineAvailable: boolean
  readonly downloadBusy: boolean
  readonly rowPending: boolean
  readonly pendingControl?: CodevalancheDesktopLocalAiRowPrimaryControl | null
  readonly runtime: CodevalancheDesktopLocalAiRuntimeClient | null
  readonly compatibility: CodevalancheDesktopLocalAiCompatibilityClient | null
  /** False when the engine process did not answer at all. */
  readonly engineReachable?: boolean
}): CodevalancheDesktopLocalAiRowRuntimeControls {
  const status = input.runtime?.status ?? "installed_stopped"
  const engineReachable = input.engineReachable ?? input.runtime?.engineReachable ?? true
  const statusLabel = engineReachable
    ? settingsT(CODEVALANCHE_LOCAL_RUNTIME_STATUS_LABEL_KEYS[status])
    : settingsT("settings.localModels.disconnected")
  const runtimeHoldsModel = status !== "installed_stopped"
  const incompatible = input.compatibility?.verdict === "blocked"
  const fileOperationsReason = runtimeHoldsModel
    ? status === "busy"
      ? settingsT("settings.localModels.thisModelIsAnsweringARequestStopThe")
      : settingsT("settings.localModels.unloadThisModelBeforeChangingItsFiles")
    : null

  const base = {
    status,
    statusLabel,
    runtimeHoldsModel,
    fileOperationsDisabled: runtimeHoldsModel,
    fileOperationsReason,
  }

  if (!input.installed) {
    return { ...base, primaryControl: null, primaryLabel: null, primaryDisabled: true, primaryReason: null }
  }

  if (!engineReachable) {
    // The engine process is gone, so nothing is holding this model's weights.
    // File operations stay LIVE: their action door starts the engine first and
    // the engine remains the authority that refuses once it is back. Disabling
    // them here turned Remove into a dead control exactly when users most
    // wanted it (a wedged engine).
    return {
      ...base,
      runtimeHoldsModel: false,
      fileOperationsDisabled: false,
      fileOperationsReason: null,
      primaryControl: "restart",
      primaryLabel: "settings.localModels.restartEngine",
      primaryDisabled: input.pendingControl === "restart",
      primaryReason: createCodevalancheSettingsMessage("settings.localModels.engineStoppedResponding"),
    }
  }

  if (status === "recovery_required") {
    return {
      ...base,
      primaryControl: "recover",
      primaryLabel: "settings.localModels.recover",
      primaryDisabled: input.pendingControl === "recover",
      primaryReason: input.runtime?.recoveryReason
        ? createCodevalancheDesktopLocalAiErrorMessage(input.runtime.recoveryReason)
        : null,
    }
  }

  if (runtimeHoldsModel) {
    const waiting = status === "starting" || status === "stopping"
    return {
      ...base,
      primaryControl: "unload",
      primaryLabel: status === "busy" ? "settings.localModels.busy" : "settings.localModels.unload",
      primaryDisabled: waiting || status === "busy" || input.pendingControl === "unload",
      primaryReason: status === "busy"
        ? createCodevalancheSettingsMessage("settings.localModels.thisModelIsAnsweringARequestRightNow")
        : waiting
          ? createCodevalancheSettingsMessage(CODEVALANCHE_LOCAL_RUNTIME_STATUS_LABEL_KEYS[status])
          : null,
    }
  }

  const blockedReason = incompatible
    ? input.compatibility?.blockedReason
      ? createCodevalancheDesktopLocalAiErrorMessage({ code: "codevalanche_local_model_incompatible" })
      : createCodevalancheSettingsMessage("settings.localModels.incompatibleBuild")
    : !input.engineAvailable
      ? createCodevalancheSettingsMessage("settings.localModels.theCodevalancheLocalEngineIsNotRunning")
      : input.downloadBusy
        ? createCodevalancheSettingsMessage("settings.localModels.waitForTheDownloadToFinish")
        : null
  return {
    ...base,
    primaryControl: "start",
    primaryLabel: "settings.localModels.start",
    primaryDisabled: Boolean(blockedReason) || input.rowPending || input.pendingControl === "start",
    primaryReason: blockedReason,
  }
}
