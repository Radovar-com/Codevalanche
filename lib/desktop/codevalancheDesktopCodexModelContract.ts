import { findCodevalancheRemoteModelCatalogEntry } from "../ai/codevalancheRemoteModelCatalog.ts"

type CodevalancheDesktopCodexReasoningEffort = string

export type CodevalancheDesktopCodexModelCapability = {
  readonly model: string
  readonly qualifiedModelId: `codex:${string}`
  readonly label: string
  readonly supportedReasoningEfforts: readonly CodevalancheDesktopCodexReasoningEffort[]
  readonly defaultReasoningEffort: CodevalancheDesktopCodexReasoningEffort
}
/**
 * Latest account-backed model/list capture behind this static fallback.
 * On 2026-09-24 the bundled 0.156.0 CLI returned Astra, Sol, Luna, the three
 * GPT-5.6 variants and GPT-5.5 with the efforts recorded below. The GPT-5.4,
 * GPT-5.4 Mini and Codex Spark rows are retained product-policy entries; they
 * were not in that account's live list and are still subject to native
 * admission. This fallback runs no discovery during boot.
 *
 * Typed as string so the staleness comparison with the acknowledged version
 * remains valid after TypeScript literal inference.
 */
export const CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_SOURCE_VERSION: string = "0.156.0"

/**
 * The shipped CLI version against which the fallback was reviewed. The prior
 * 0.154.0, 0.155.1 and 0.156.0 bumps only re-acknowledged the 0.153.4 snapshot
 * because an account-backed capture was unavailable then. The 2026-09-24
 * account-backed capture now matches the shipped 0.156.0 binary. A contract
 * test binds this acknowledgement to the CLI pin, so a future CLI bump has to
 * review the catalog again. Sol and Luna required no CLI bump here.
 *
 * 0.156.1 (2026-09-24, lane CX) is a RE-ACKNOWLEDGEMENT, without an account.
 * Its unauthenticated catalogue, read by the product's own model/list reader
 * on both binaries the same night: 0.156.0's five ids plus `gpt-6-sol` and
 * `gpt-6-luna`, whose efforts equal the rows above; the app-server schema is
 * byte-identical. `SOURCE_VERSION` stays 0.156.0 (the account-backed
 * capture), so `isStale()` is true again, as intended.
 *
 * 0.179.0 (2026-12-23) is a RE-ACKNOWLEDGEMENT, without an account, from the bundled
 * catalog of the shipped binary: every row here except GPT-5.4 is still in it with the
 * same efforts; its newer models reach the picker through the live `model/list`.
 */
export const CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_ACKNOWLEDGED_CLI_VERSION: string = "0.179.0"

/**
 * Whether the pinned catalog is behind the shipped runtime.
 *
 * A matching version does not make the fallback a live catalog: callers use
 * its separate `source: "static-snapshot"` even when this returns false.
 */
export function isCodevalancheDesktopCodexModelSnapshotStale(runtimeVersion = CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_ACKNOWLEDGED_CLI_VERSION): boolean {
  return CODEVALANCHE_DESKTOP_CODEX_MODEL_SNAPSHOT_SOURCE_VERSION
    !== runtimeVersion
}

/**
 * Account-visible Codex model contract, excluding hidden internal models.
 *
 * Each `label` is the name Codex itself declares for the model (owner, 12 Oct
 * 2026: a model that runs in the Codex harness is called what Codex calls it,
 * everywhere): the `display_name` of the catalog bundled in the shipped CLI,
 * pinned in codexCliLocalEngineFallbackMetadata.generated.json and bound to
 * these rows by tests/codevalanche-codex-harness-declared-model-names.test.mts.
 * This file stays browser-safe, so the names are copied, not imported. A live
 * `model/list` answer replaces them in the models route; a row the bundled
 * catalog does not name (GPT-5.4 Mini, Codex Spark) keeps its curated label.
 */
export const CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES = [
  {
    model: "gpt-6-astra",
    qualifiedModelId: "codex:gpt-6-astra",
    label: "GPT-6-Astra",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-6-sol",
    qualifiedModelId: "codex:gpt-6-sol",
    label: "GPT-6-Sol",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-6-luna",
    qualifiedModelId: "codex:gpt-6-luna",
    label: "GPT-6-Luna",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.6-sol",
    qualifiedModelId: "codex:gpt-5.6-sol",
    label: "GPT-5.6-Sol",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.6-terra",
    qualifiedModelId: "codex:gpt-5.6-terra",
    label: "GPT-5.6-Terra",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.6-luna",
    qualifiedModelId: "codex:gpt-5.6-luna",
    label: "GPT-5.6-Luna",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.5",
    qualifiedModelId: "codex:gpt-5.5",
    label: "GPT-5.5",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.4",
    qualifiedModelId: "codex:gpt-5.4",
    label: "GPT-5.4",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.4-mini",
    qualifiedModelId: "codex:gpt-5.4-mini",
    label: "GPT-5.4 Mini",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.3-codex-spark",
    qualifiedModelId: "codex:gpt-5.3-codex-spark",
    label: "GPT-5.3 Codex Spark",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
] as const satisfies readonly CodevalancheDesktopCodexModelCapability[]

export function getCodevalancheDesktopCodexModelCapability(
  modelId: unknown,
): CodevalancheDesktopCodexModelCapability | null {
  if (typeof modelId !== "string") return null
  const normalized = modelId.trim().toLowerCase().replace(/^codex:/, "")
  const builtin: CodevalancheDesktopCodexModelCapability | null = CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.find(
    (capability) => capability.model === normalized,
  ) ?? null
  // W7-MODELS: a row of the signed model catalog wins over the built-in one
  // and names models this build does not know. Codex always has a default
  // level, so a catalog row that names none keeps the built-in default, or
  // contributes no capability for a model this build has never seen.
  const entry = normalized ? findCodevalancheRemoteModelCatalogEntry(`codex:${normalized}`) : null
  if (!entry || entry.provider !== "codex") return builtin
  const supportedReasoningEfforts = entry.reasoningEfforts ?? builtin?.supportedReasoningEfforts ?? []
  const defaultReasoningEffort = entry.defaultReasoningEffort
    ?? (builtin && supportedReasoningEfforts.includes(builtin.defaultReasoningEffort) ? builtin.defaultReasoningEffort : null)
  if (defaultReasoningEffort === null) return builtin
  return {
    model: builtin?.model ?? normalized,
    qualifiedModelId: builtin?.qualifiedModelId ?? `codex:${normalized}`,
    label: entry.label,
    supportedReasoningEfforts,
    defaultReasoningEffort,
  }
}
