import nativeCodexMetadata from "../desktop/codexCliLocalEngineFallbackMetadata.generated.json" with { type: "json" }
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { type CodevalancheModelWindowTokenBounds, CODEVALANCHE_CLAUDE_CODE_DEFAULT_WINDOW_TOKENS } from "../desktop/codevalancheDesktopLearnedModelWindowStore.ts"

/**
 * Only the retained Node code (compat/motor-node) asks this. The app's answer,
 * for the model list and for a handoff alike, is the native
 * `models/model_window.rs`, which alone reads the list of declared windows.
 *
 * #52 (owner, 11 Oct 2026): one answer to "how large is this model's context
 * window, and who says so", for every provider. Native first, learned second,
 * and an estimate never silently:
 *
 *   native   the harness's own number. Live, for THIS run, when the caller has
 *            it (ZCode's `available[]`: `readCodevalancheZCodeAvailableModelWindow`
 *            in `zcodeSubscriptionContract.ts`; a loaded local engine); otherwise the
 *            harness's own fixed naming: Codex's bundled model catalog (window x
 *            effective percent, as Codex itself computes it), Claude Code's
 *            `[1m]` suffix for the 1M variant, and Gemini CLI's `tokenLimit`.
 *   learned  what the same harness REPORTED for the same model at the end of an
 *            earlier turn (this conversation's journal, else the app-data store).
 *            It outranks the bundled Codex catalog: a running CLI (an updated
 *            runtime pack, the account's remote model list) may already differ
 *            from the catalog pinned at build time, and its own report is the
 *            fresher native number.
 *   harness_default  (#52, integrator decision 11 Oct, option D) nothing above
 *            names the model, so the harness runs it at its OWN default window,
 *            which is the number it compacts against: Claude Code 200 000, Codex
 *            272 000 x 95%. That is every vendor gateway, and a Codex slug its
 *            bundled catalog does not name, until a native turn says more. Not
 *            an estimate of ours: the handoff readback says "harness default".
 *   estimate no number at all (a local server, a harness with no default); the
 *            caller budgets against its conservative default; the readback says so.
 *
 * Pure: the caller reads the live reading and the learned store and passes them in.
 */
type CodevalancheModelWindowResolution = CodevalancheModelWindowTokenBounds<number | null> & {
  readonly source: "native" | "learned" | "harness_default" | "estimate"
}
export type { CodevalancheModelWindowResolution as CodevalancheResolvedModelWindow }

export type CodevalancheModelWindowReading = {
  readonly windowTokens: number | null | undefined
  readonly maxOutputTokens?: number | null
}

const positive = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null

/**
 * Codex's own default when a catalog row names no percent. The pinned fallback
 * model states it (95), and a real 0.156.1 rollout on gpt-5.5 (catalog window
 * 272 000) reported `model_context_window` 258 400 = 272 000 x 95%
 * (`tests/_fixtures/codex-rollout-01561`).
 */
const CODEX_DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT = 95

/** The window Codex itself budgets for a model it ships in its catalog, or null for a slug it does not know. */
export function readCodevalancheCodexCatalogModelWindow(selectedModelId: string): number | null {
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if (selection.kind !== "qualified" || (selection.driverId !== "codex" && selection.driverId !== "openai")) return null
  const row = nativeCodexMetadata.nativeCatalog.find(model => model.slug === selection.modelId) as
    { context_window?: unknown; effective_context_window_percent?: unknown } | undefined
  const window = positive(row?.context_window)
  if (window === null) return null
  const percent = positive(row?.effective_context_window_percent) ?? CODEX_DEFAULT_EFFECTIVE_CONTEXT_WINDOW_PERCENT
  return Math.floor(window * Math.min(percent, 100) / 100)
}

/** Claude Code's own default window (evidence beside its definition, in the learned store). */
export { CODEVALANCHE_CLAUDE_CODE_DEFAULT_WINDOW_TOKENS }

/**
 * Codex's window for a slug its catalog does not name: the pinned 0.156.1
 * fallback model (`model` in the generated metadata, checked against
 * openai/codex `model_info.rs`), context_window 272 000 x 95% = 258 400.
 */
export const CODEVALANCHE_CODEX_DEFAULT_WINDOW_TOKENS = Math.floor(
  nativeCodexMetadata.model.context_window * Math.min(nativeCodexMetadata.model.effective_context_window_percent, 100) / 100)

/** Local routes keep the conservative estimate: a small local model's window is the engine's, never the harness's cloud default. */
const LOCAL_DRIVERS = new Set(["creator-local", "codevalanche-local", "lmstudio", "openai-compatible-local"])

/** The harness's own default window for a cloud model it was not told about, or null (a local route, or a harness with no default). */
export function readCodevalancheHarnessDefaultModelWindow(selectedModelId: string, harnessId: string | null | undefined): number | null {
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if (selection.kind !== "qualified" || LOCAL_DRIVERS.has(selection.driverId)) return null
  return harnessId === "claude-code" ? CODEVALANCHE_CLAUDE_CODE_DEFAULT_WINDOW_TOKENS
    : harnessId === "codex" ? CODEVALANCHE_CODEX_DEFAULT_WINDOW_TOKENS : null
}

/**
 * Claude Code names the 1M-context variant of a model with a `[1m]` suffix
 * (`claude-fable-5-1[1m]`, "Fable 5.1 (1M context)" in its own model list; a
 * gateway vendor documents `kimi-k3[1m]` the same way).
 */
export function readCodevalancheClaudeCodeSuffixWindow(selectedModelId: string): number | null {
  return /\[1m\]$/iu.test(selectedModelId.trim()) ? 1_000_000 : null
}

/**
 * Gemini CLI's own `tokenLimit(model)` (packages/core `tokenLimits.ts`), the
 * number it compacts and refuses against. Mirrored, not read at run time: the
 * installed package ships it inside content-hashed bundle chunks, so there is
 * no stable path to read. `tests/codevalanche-gemini-cli-token-limits.test.mts`
 * pins this table to the version it was read from, and re-reads the installed
 * bundle when that version is present.
 */
export const CODEVALANCHE_GEMINI_CLI_TOKEN_LIMITS = {
  cliVersion: "0.63.0",
  /** `DEFAULT_TOKEN_LIMIT`: every model the switch does not name, and the 1 048 576 it returns for the Gemini models it does. */
  defaultTokenLimit: 1_048_576,
  /** `GEMMA_4_TOKEN_LIMIT` for `GEMMA_4_31B_IT_MODEL` and `GEMMA_4_26B_A4B_IT_MODEL`. */
  models: { "gemma-4-31b-it": 256_000, "gemma-4-26b-a4b-it": 256_000 } as Readonly<Record<string, number>>,
} as const

/** The window Gemini CLI itself budgets for a model on its route, or null for another route. */
function readCodevalancheGeminiCliTokenLimit(selectedModelId: string): number | null {
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if (selection.kind !== "qualified" || selection.driverId !== "gemini") return null
  const { models, defaultTokenLimit } = CODEVALANCHE_GEMINI_CLI_TOKEN_LIMITS
  return Object.hasOwn(models, selection.modelId) ? models[selection.modelId]! : defaultTokenLimit
}

function reading(value: CodevalancheModelWindowReading | null | undefined, source: CodevalancheModelWindowResolution["source"]): CodevalancheModelWindowResolution | null {
  const windowTokens = positive(value?.windowTokens)
  return windowTokens === null ? null : { windowTokens, maxOutputTokens: positive(value?.maxOutputTokens), source }
}

export function resolveCodevalancheModelWindow(input: {
  readonly selectedModelId: string
  readonly harnessId: string | null | undefined
  /** The harness's own number for THIS run, when the caller already has it. */
  readonly native?: CodevalancheModelWindowReading | null
  /** The harness's own report for this model from an earlier turn. */
  readonly learned?: CodevalancheModelWindowReading | null
}): CodevalancheModelWindowResolution {
  const selectedModelId = (input.selectedModelId || "").trim()
  const pinned = input.harnessId === "codex" ? readCodevalancheCodexCatalogModelWindow(selectedModelId)
    : input.harnessId === "claude-code" ? readCodevalancheClaudeCodeSuffixWindow(selectedModelId)
      : input.harnessId === "gemini-cli" ? readCodevalancheGeminiCliTokenLimit(selectedModelId) : null
  return reading(input.native, "native")
    ?? reading(input.learned, "learned")
    ?? reading({ windowTokens: pinned }, "native")
    ?? reading({ windowTokens: readCodevalancheHarnessDefaultModelWindow(selectedModelId, input.harnessId) }, "harness_default")
    ?? { windowTokens: null, maxOutputTokens: null, source: "estimate" }
}

