import { getEnvironment } from '../../../../../lib/config/environment.ts'
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { writeJsonFileAtomicSync } from "../../../../../lib/codevalanche/workspace/workspaceAtomicWriteSync.ts"
import {
  isCodevalancheNativeCloudCredentialRoute,
  readCodevalancheLearnedModelWindowKey,
  resolveCodevalancheLearnedModelWindowStorePath,
  type CodevalancheLearnedModelWindowHarnessId,
} from "../../../../../lib/desktop/codevalancheDesktopLearnedModelWindowStore.ts"

/**
 * #141 (12 Oct 2026): WHERE CLAUDE CODE COMPACTS ITS OWN CONTEXT, LEARNED.
 *
 * Claude Code starts its automatic compaction at
 * `window - min(maxOutputTokens, 20 000) - 13 000` (2.1.296), where `window`
 * is its auto-compact window, and that window comes from the server (client
 * data, experiments), not from anything the CLI prints. The owner's 1M session
 * compacted at 367 236 / 367 841 / 372 608 tokens: a 400 000 window, invisible
 * from here. The meter still read "37% used, 63% left" a moment before.
 *
 * So the threshold is learned from what Claude Code itself reports when it
 * compacts on its own: `system/compact_boundary` with `trigger: "auto"` names
 * `pre_tokens`, the context it compacted. That is never below the threshold
 * (the check runs before each request, so one large tool result can carry it
 * well past: the same session's first compaction was at 539 120). The lowest
 * of the last few observations is therefore the closest reading, and a server
 * change rolls the old ones out. It is shown labelled `learned`, never as
 * exact.
 *
 * Per harness, model and credential route: the server decides per account
 * kind. Only native cloud routes (the user's own Anthropic account or key)
 * write, as for the learned window (`codevalancheDesktopLearnedModelWindowStore.ts`):
 * a gateway's or local engine's compaction is not the model's. Same rules as
 * that store: app data only, bounded, schema-checked on every read, written
 * without a lock (last writer wins), and never fails a run.
 */
const CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_FORMAT = "codevalanche.desktop.learned_auto_compact_thresholds.v1"
const CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_MAX_ENTRIES = 64
/** Observations kept per key; the lowest of them is the threshold. */
const CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_OBSERVATIONS = 5
const STORE_FILE_NAME = "learned-auto-compact-thresholds.json"
const MAX_STORE_BYTES = 64 * 1024
const MAX_TOKENS = 100_000_000

type CodevalancheLearnedAutoCompactThreshold = {
  readonly harnessId: CodevalancheLearnedModelWindowHarnessId
  readonly modelId: string
  readonly credentialRoute: string
  /** The context each automatic compaction started from, newest first. */
  readonly observedTokens: readonly number[]
  readonly observedAt: string
}

const positiveTokens = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_TOKENS ? value as number : null

function resolveStorePath(env: Record<string, string | undefined>): string | null {
  const windowStore = resolveCodevalancheLearnedModelWindowStorePath(env)
  return windowStore ? path.join(/*turbopackIgnore: true*/ path.dirname(/*turbopackIgnore: true*/ windowStore), STORE_FILE_NAME) : null
}

function readKey(input: { readonly harnessId: string | null | undefined; readonly credentialRoute: string | null | undefined; readonly selectedModelId: string | null | undefined }) {
  if (!isCodevalancheNativeCloudCredentialRoute(input.harnessId, input.credentialRoute)) return null
  const key = readCodevalancheLearnedModelWindowKey(input.harnessId, input.selectedModelId)
  return key ? { ...key, credentialRoute: input.credentialRoute as string } : null
}

function normalizeEntry(value: unknown): CodevalancheLearnedAutoCompactThreshold | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const key = readKey({ harnessId: row.harnessId as string, credentialRoute: row.credentialRoute as string, selectedModelId: row.modelId as string })
  const observed = Array.isArray(row.observedTokens) ? row.observedTokens.map(positiveTokens) : []
  if (!key || key.modelId !== row.modelId || observed.length === 0 || observed.length > CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_OBSERVATIONS
    || observed.some(tokens => tokens === null) || typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))) return null
  return { ...key, observedTokens: observed as number[], observedAt: row.observedAt }
}

function readEntries(storePath: string, forWrite: boolean): CodevalancheLearnedAutoCompactThreshold[] {
  let raw: string
  try {
    if (statSync(/*turbopackIgnore: true*/ storePath).size > MAX_STORE_BYTES) throw new Error("learned_auto_compact_threshold_store_oversize")
    raw = readFileSync(/*turbopackIgnore: true*/ storePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    if (forWrite) throw error
    return []
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { if (forWrite) throw error; return [] }
  const document = parsed as { format?: unknown; entries?: unknown } | null
  if (!document || document.format !== CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_FORMAT || !Array.isArray(document.entries)) {
    if (forWrite) throw new Error("learned_auto_compact_threshold_store_unknown")
    return []
  }
  return document.entries.flatMap(entry => { const normalized = normalizeEntry(entry); return normalized ? [normalized] : [] })
}

/** The learned threshold: the lowest context an automatic compaction was observed to start from. */
function readCodevalancheLearnedAutoCompactThresholdTokens(entry: Pick<CodevalancheLearnedAutoCompactThreshold, "observedTokens"> | null): number | null {
  return entry && entry.observedTokens.length > 0 ? Math.min(...entry.observedTokens) : null
}

/** What was learned for this harness, model and route, or null. Never throws. */
export function readCodevalancheLearnedAutoCompactThreshold(
  input: { readonly harnessId: string | null | undefined; readonly credentialRoute: string | null | undefined; readonly selectedModelId: string | null | undefined },
  env: Record<string, string | undefined> = getEnvironment(),
): number | null {
  try {
    const key = readKey(input)
    const storePath = resolveStorePath(env)
    if (!key || !storePath) return null
    return readCodevalancheLearnedAutoCompactThresholdTokens(readEntries(storePath, false)
      .find(entry => entry.harnessId === key.harnessId && entry.modelId === key.modelId && entry.credentialRoute === key.credentialRoute) ?? null)
  } catch {
    return null
  }
}

/**
 * Remember one automatic compaction the harness reported. Returns the learned
 * threshold after it (null when nothing could be learned or written); never
 * fails the run.
 */
export function recordCodevalancheLearnedAutoCompactThreshold(
  input: {
    readonly harnessId: CodevalancheLearnedModelWindowHarnessId
    readonly credentialRoute: string | null | undefined
    readonly selectedModelId: string | null | undefined
    readonly compactedFromTokens: number | null | undefined
    readonly observedAt?: string
  },
  env: Record<string, string | undefined> = getEnvironment(),
): number | null {
  try {
    const key = readKey(input)
    const tokens = positiveTokens(input.compactedFromTokens)
    const storePath = resolveStorePath(env)
    if (!key || tokens === null || !storePath) return null
    const same = (entry: CodevalancheLearnedAutoCompactThreshold) =>
      entry.harnessId === key.harnessId && entry.modelId === key.modelId && entry.credentialRoute === key.credentialRoute
    // Strict read: bytes this version cannot vouch for are left alone, never replaced.
    const entries = readEntries(storePath, true)
    const previous = entries.find(same)
    const entry: CodevalancheLearnedAutoCompactThreshold = { ...key,
      observedTokens: [tokens, ...(previous?.observedTokens ?? [])].slice(0, CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_OBSERVATIONS),
      observedAt: input.observedAt ?? new Date().toISOString() }
    const next = [entry, ...entries.filter(row => !same(row))]
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
      .slice(0, CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_MAX_ENTRIES)
    writeJsonFileAtomicSync(storePath, { format: CODEVALANCHE_LEARNED_AUTO_COMPACT_THRESHOLD_FORMAT, entries: next })
    return readCodevalancheLearnedAutoCompactThresholdTokens(entry)
  } catch {
    // Learning a threshold is telemetry; it never fails a run.
    return null
  }
}
