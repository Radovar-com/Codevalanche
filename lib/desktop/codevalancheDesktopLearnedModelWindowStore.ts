import { getEnvironment } from '../config/environment.ts'
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { writeJsonFileAtomicSync } from "../codevalanche/workspace/workspaceAtomicWriteSync.ts"

/**
 * #52 (owner, 11 Oct 2026): a model's context window comes from what its native
 * harness REPORTED, for every provider, never from a hand-written list that goes
 * stale. A harness names the window only once a turn has run, so the last
 * window (and output ceiling) each native cloud route reported is remembered
 * here, per model, across conversations and restarts. A fresh session after a
 * model switch then budgets against the model's own number instead of 16 384.
 *
 * Only NATIVE CLOUD routes write: Claude Code on the user's own Anthropic
 * account or key, Codex on the user's own OpenAI account or key. On a vendor
 * gateway or a local route the harness's number is its own guess about a model
 * it does not know (Claude Code: 200 000; Codex: 272 000 x 95%), and a guess
 * must never become a remembered fact.
 *
 * App data only (`CODEVALANCHE_DESKTOP_USER_DATA_DIR`): no locator, no store.
 * Small and bounded, schema-checked on every read, and written WITHOUT a lock
 * (#52 follow-up, 11 Oct): a fresh temp file renamed over the store, last
 * writer wins. A lock left by a crash is never auto-deleted here, so it would
 * silently end learning for good; losing one racing entry costs nothing, the
 * next turn on that model reports it again.
 */
const CODEVALANCHE_LEARNED_MODEL_WINDOW_FORMAT = "codevalanche.desktop.learned_model_windows.v1"
const CODEVALANCHE_LEARNED_MODEL_WINDOW_MAX_ENTRIES = 64
const STORE_FILE_NAME = "learned-model-windows.json"
const MAX_STORE_BYTES = 64 * 1024
// Sanity ceiling: no context window or output ceiling is a hundred million tokens.
const MAX_TOKENS = 100_000_000

/**
 * Claude Code's window for a model it does not know: what it reports, and
 * compacts against, on a vendor gateway (#52, integrator decision 11 Oct,
 * option D: shown as `harness_default`, never learned as the model's). Evidence:
 * three completed runs on a non-Anthropic endpoint (`deepseek-r1:14b`, wave-3
 * acceptance binary) each reported `modelUsage[*].contextWindow 200000`
 * (`claudeCliStreamCollector.ts`, `localEngine` option note). No recorded
 * vendor-gateway run exists in the repo; a gateway is the same mechanism (another
 * `ANTHROPIC_BASE_URL`, a model id Claude Code does not know), so the same
 * default is assumed there.
 */
export const CODEVALANCHE_CLAUDE_CODE_DEFAULT_WINDOW_TOKENS = 200_000

export type CodevalancheLearnedModelWindowHarnessId = "claude-code" | "codex"

export type CodevalancheModelWindowTokenBounds<WindowTokens extends number | null> = {
  readonly windowTokens: WindowTokens
  readonly maxOutputTokens: number | null
}

export type CodevalancheLearnedModelWindow = CodevalancheModelWindowTokenBounds<number> & {
  readonly harnessId: CodevalancheLearnedModelWindowHarnessId
  /** Alias-normalized qualified id (`claude:x` is stored as `anthropic-cli:x`). */
  readonly modelId: string
  readonly observedAt: string
}

/** The drivers whose window the harness knows natively, and the credential routes that reach them. */
const NATIVE_CLOUD_ROUTES: Readonly<Record<CodevalancheLearnedModelWindowHarnessId, { readonly drivers: ReadonlySet<string>; readonly credentialRoutes: ReadonlySet<string> }>> = {
  "claude-code": { drivers: new Set(["anthropic", "anthropic-cli"]), credentialRoutes: new Set(["subscription", "anthropic_api_key"]) },
  codex: { drivers: new Set(["codex", "openai"]), credentialRoutes: new Set(["subscription", "openai_api_key"]) },
}

const isLearnedHarness = (value: unknown): value is CodevalancheLearnedModelWindowHarnessId =>
  value === "claude-code" || value === "codex"
const positiveTokens = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_TOKENS ? value as number : null

/** Whether this harness reaches this driver's model natively (not a gateway, not a local engine). */
export function isCodevalancheNativeCloudModelWindowRoute(harnessId: string | null | undefined, driverId: string | null | undefined): boolean {
  if (!isLearnedHarness(harnessId) || typeof driverId !== "string") return false
  const selection = classifyCodevalancheModelSelection(`${driverId}:model`)
  return selection.kind === "qualified" && NATIVE_CLOUD_ROUTES[harnessId].drivers.has(selection.driverId)
}

/** Whether a run's credential route reaches its harness's own vendor (never a gateway or a local engine). */
export function isCodevalancheNativeCloudCredentialRoute(harnessId: string | null | undefined, credentialRoute: string | null | undefined): boolean {
  return isLearnedHarness(harnessId) && NATIVE_CLOUD_ROUTES[harnessId].credentialRoutes.has(credentialRoute ?? "")
}

/** The store key of one selection on one harness, or null when that pair is not a native cloud route. */
export function readCodevalancheLearnedModelWindowKey(harnessId: string | null | undefined, selectedModelId: string | null | undefined): { harnessId: CodevalancheLearnedModelWindowHarnessId; modelId: string } | null {
  if (!isLearnedHarness(harnessId) || typeof selectedModelId !== "string") return null
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  if (selection.kind !== "qualified" || !NATIVE_CLOUD_ROUTES[harnessId].drivers.has(selection.driverId) || selection.qualifiedId.length > 256) return null
  return { harnessId, modelId: selection.qualifiedId }
}

export function resolveCodevalancheLearnedModelWindowStorePath(env: Record<string, string | undefined> = getEnvironment()): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ userDataDir), STORE_FILE_NAME)
}

function normalizeEntry(value: unknown): CodevalancheLearnedModelWindow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const key = readCodevalancheLearnedModelWindowKey(row.harnessId as string, row.modelId as string)
  const windowTokens = positiveTokens(row.windowTokens)
  const maxOutputTokens = row.maxOutputTokens === null ? null : positiveTokens(row.maxOutputTokens)
  if (!key || key.modelId !== row.modelId || windowTokens === null || (row.maxOutputTokens !== null && maxOutputTokens === null)
    || typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))) return null
  return { harnessId: key.harnessId, modelId: key.modelId, windowTokens, maxOutputTokens, observedAt: row.observedAt }
}

/** Reads drop what they cannot vouch for; a write refuses (throws) rather than replace bytes it does not understand. */
function readEntries(storePath: string, forWrite: boolean): CodevalancheLearnedModelWindow[] {
  let raw: string
  try {
    if (statSync(/*turbopackIgnore: true*/ storePath).size > MAX_STORE_BYTES) throw new Error("learned_model_window_store_oversize")
    raw = readFileSync(/*turbopackIgnore: true*/ storePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    if (forWrite) throw error
    return []
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { if (forWrite) throw error; return [] }
  const document = parsed as { format?: unknown; entries?: unknown } | null
  if (!document || document.format !== CODEVALANCHE_LEARNED_MODEL_WINDOW_FORMAT || !Array.isArray(document.entries)) {
    if (forWrite) throw new Error("learned_model_window_store_unknown")
    return []
  }
  return document.entries.flatMap(entry => { const normalized = normalizeEntry(entry); return normalized ? [normalized] : [] })
}

/** The last window this harness reported for this model on a native cloud route, or null. Never throws. */
export function readCodevalancheLearnedModelWindow(
  input: { readonly harnessId: string | null | undefined; readonly selectedModelId: string | null | undefined },
  env: Record<string, string | undefined> = getEnvironment(),
): CodevalancheLearnedModelWindow | null {
  try {
    const key = readCodevalancheLearnedModelWindowKey(input.harnessId, input.selectedModelId)
    const storePath = resolveCodevalancheLearnedModelWindowStorePath(env)
    if (!key || !storePath) return null
    return readEntries(storePath, false).find(entry => entry.harnessId === key.harnessId && entry.modelId === key.modelId) ?? null
  } catch {
    return null
  }
}

/**
 * Remember what the harness reported at the end of a turn. Written only from a
 * native cloud credential route, only when the value is new or changed (an
 * unchanged reading touches nothing), and never fails the run: true only when
 * the store was written.
 */
export function recordCodevalancheLearnedModelWindow(
  input: {
    readonly harnessId: CodevalancheLearnedModelWindowHarnessId
    readonly credentialRoute: string | null | undefined
    readonly selectedModelId: string | null | undefined
    readonly windowTokens: number | null | undefined
    readonly maxOutputTokens?: number | null
    readonly observedAt?: string
  },
  env: Record<string, string | undefined> = getEnvironment(),
): boolean {
  try {
    if (!isCodevalancheNativeCloudCredentialRoute(input.harnessId, input.credentialRoute)) return false
    const key = readCodevalancheLearnedModelWindowKey(input.harnessId, input.selectedModelId)
    const windowTokens = positiveTokens(input.windowTokens)
    const storePath = resolveCodevalancheLearnedModelWindowStorePath(env)
    if (!key || windowTokens === null || !storePath) return false
    const reportedMaxOutput = positiveTokens(input.maxOutputTokens)
    const same = (entry: CodevalancheLearnedModelWindow) => entry.harnessId === key.harnessId && entry.modelId === key.modelId
    const known = readEntries(storePath, false).find(same)
    if (known && known.windowTokens === windowTokens && known.maxOutputTokens === (reportedMaxOutput ?? known.maxOutputTokens)) return false
    // Strict re-read: bytes this version cannot vouch for are left alone, never replaced.
    const entries = readEntries(storePath, true)
    const previous = entries.find(same)
    const entry: CodevalancheLearnedModelWindow = { ...key, windowTokens,
      maxOutputTokens: reportedMaxOutput ?? previous?.maxOutputTokens ?? null, observedAt: input.observedAt ?? new Date().toISOString() }
    // Bounded: the most recently observed models stay.
    const next = [entry, ...entries.filter(row => !same(row))]
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
      .slice(0, CODEVALANCHE_LEARNED_MODEL_WINDOW_MAX_ENTRIES)
    // A uniquely named temp file (`<store>.tmp.<pid>.<uuid>`, created exclusively)
    // renamed over the store: a leftover temp or lock file never blocks this.
    writeJsonFileAtomicSync(storePath, { format: CODEVALANCHE_LEARNED_MODEL_WINDOW_FORMAT, entries: next })
    return true
  } catch {
    // Learning a window is telemetry; it never fails a run.
    return false
  }
}
