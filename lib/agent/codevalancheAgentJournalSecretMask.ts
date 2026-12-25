import { createHash, createHmac } from "node:crypto"

import { findNativeSecretShapes } from "../codevalanche/redaction/secretShapes.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"

/**
 * #142 (owner, 12 Oct 2026): clear secret patterns are masked AT SAVE.
 *
 * WHAT. The persisted copy of a run's raw output -- `tool.stdout`/`tool.stderr`
 * chunks and the text of `evidence.added` (`stream_json`, `summary`, and the
 * old duplicate `line`) -- never stores a JSON Web Token, a `Bearer` token, a
 * `password=` / `"password": "..."` value, an `sk-...` API key, or one of a few
 * other prefixes that are secrets by construction (GitHub, GitLab, Slack,
 * Google, AWS key ids, PEM private key bodies), nor, in what is written now, any
 * other vendor key of `contracts/redaction/shapes.json`. The same masker runs over the
 * history an archive compaction rewrites (`codevalancheAgentDurableEventLogCompaction.ts`),
 * so old history is masked too. The phone reads the journal (`.../events`,
 * `.../events/detail`), so it only ever sees the masked copy.
 *
 * `diff` AND `artifact` (CV-024, security audit 17 Oct 2026). These are
 * machine-read records (the proposed change the user decides on, receipts,
 * harness verification frames), so a record with no clear secret keeps its
 * bytes exactly. One that DOES carry a clear secret is stored as a redacted
 * display copy marked `contentMasked: true` with `contentSha256` of the
 * original bytes: the secret never reaches disk or the phone, and a reader
 * that needs the exact bytes can see this is not them.
 *
 * WHAT IS NOT MASKED. Event kinds other than the three above are
 * structure, not raw output. A pattern that is only probably a secret (a bare
 * long hex string, a `password:` in prose) is left alone: a false mask hides
 * the owner's own text, which is the failure this rule must not create.
 *
 * THE FORMAT. The recognisable prefix, an ellipsis and a stable short tag:
 * `eyJ…[masked·3f9a01c2]`, `Bearer …[masked·…]`, `"password": "…[masked·…]"`.
 * The tag is an HMAC of the secret under a key derived from the journal's own
 * audit key, so the same secret masks to the same tag across a journal (two
 * mentions can be told apart from two different tokens) and a short password
 * cannot be recovered by hashing a dictionary. Masking is idempotent: a masked
 * span never matches again, so running it twice changes nothing.
 *
 * LIVE ON SCREEN. While a run is live the desktop's own streams show the
 * original text (`observeCodevalancheAgentJournalMasking` /
 * `restoreCodevalancheAgentLiveOriginals`): an in-memory overlay of the events
 * this process masked, bounded, kept only for runs that are live or ended
 * moments ago, and never written anywhere.
 */

const MASK_TAG = "[masked·"
const ELLIPSIS = "…"
/** A cheap gate before any pattern runs: nearly every chunk has none of these. */
const TRIGGER = /eyJ|bearer|passw|passphrase|sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[abposr]-|glpat-|PRIVATE KEY/i
const MAX_SECRET_CHARS = 16 * 1024

export type CodevalancheJournalSecretMasker = {
  /** The text with every clear secret replaced; the same string when nothing matched. */
  maskText(text: string): string
  /** The event as it may be persisted; the SAME object when nothing in it was masked. */
  maskEvent(event: CodevalancheAgentEvent): CodevalancheAgentEvent
}

/**
 * @param keyMaterial the journal's audit secret (or any per-journal secret);
 *   null falls back to an unkeyed, domain-separated hash.
 * @param vendorShapes what is written now: also mask the shared list of vendor
 *   keys and every plain evidence text; a compaction of older lines passes false
 *   and keeps to the patterns and fields those were written with.
 */
export function createCodevalancheJournalSecretMasker(keyMaterial: string | null, vendorShapes = true): CodevalancheJournalSecretMasker {
  const key = keyMaterial
    ? createHmac("sha256", keyMaterial).update("codevalanche-journal-secret-mask-v1").digest()
    : null
  const tag = (secret: string): string => {
    const digest = key
      ? createHmac("sha256", key).update(secret).digest("hex")
      : createHash("sha256").update(`codevalanche-journal-secret-mask-v1\u0000${secret}`).digest("hex")
    return `${ELLIPSIS}${MASK_TAG}${digest.slice(0, 8)}]`
  }
  const maskText = (text: string): string => {
    const masked = maskCodevalancheJournalSecretText(text, tag)
    return vendorShapes ? maskVendorShapes(masked, tag) : masked
  }
  return {
    maskText,
    maskEvent: (event) => maskCodevalancheAgentEventWith(event, maskText, vendorShapes ? PLAIN_EVIDENCE_NOW : PLAIN_EVIDENCE),
  }
}

/** True when `text` already carries a mask produced by this module. */
export function isCodevalancheJournalMaskedText(text: string): boolean {
  return text.includes(`${ELLIPSIS}${MASK_TAG}`)
}

type Tag = (secret: string) => string

const PLAIN_EVIDENCE: ReadonlySet<unknown> = new Set(["stream_json", "summary"])
/** What is written now: also the copies of what an agent or its protocol said, which nothing reads back. */
const PLAIN_EVIDENCE_NOW: ReadonlySet<unknown> = new Set([...PLAIN_EVIDENCE, "native_event", "native_tool_request", "diagnostic"])

const hasDigit = (value: string) => /[0-9]/.test(value)
const alreadyMasked = (value: string) => value.startsWith(`${ELLIPSIS}${MASK_TAG}`) || value.startsWith(MASK_TAG)
const PLACEHOLDER = /^(?:[$%<*{]|(?:true|false|null|none|undefined|required|optional)$)/i

function maskCodevalancheJournalSecretText(text: string, tag: Tag): string {
  if (typeof text !== "string" || text.length === 0 || !TRIGGER.test(text)) return text
  let out = text
  // PEM private key bodies first: they can contain anything below.
  out = out.replace(/(-----BEGIN ((?:[A-Z]+ )*)PRIVATE KEY-----)([\s\S]{16,16384}?)(-----END \2PRIVATE KEY-----)/g,
    (match, begin: string, _kind: string, body: string, end: string) => alreadyMasked(body) ? match : `${begin}${tag(body)}${end}`)
  // JSON Web Tokens: three base64url segments, the first a JSON header (`eyJ`).
  out = out.replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    (match) => match.length > MAX_SECRET_CHARS ? match : `eyJ${tag(match)}`)
  // `Bearer <token>`: a token of 16+ token characters with at least one digit
  // (prose such as "Bearer authentication" has none).
  out = out.replace(/\b(bearer)(\s+)([A-Za-z0-9._~+/-]{16,}=*)(?![A-Za-z0-9._~+/=-])/gi,
    (match, scheme: string, space: string, token: string) =>
      !hasDigit(token) || token.length > MAX_SECRET_CHARS ? match : `${scheme}${space}${tag(token)}`)
  // `"password": "value"` -- JSON, and JSON quoted once more inside a JSON string.
  out = out.replace(/("(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)")(\s*:\s*)"((?:[^"\\\n]|\\[^\n]){1,4096})"/gi,
    (match, keyName: string, separator: string, value: string) =>
      alreadyMasked(value) ? match : `${keyName}${separator}"${tag(value)}"`)
  out = out.replace(/(\\"(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase)|pwd)\\")(\s*:\s*)\\"([^"\\\n]{1,4096})\\"/gi,
    (match, keyName: string, separator: string, value: string) =>
      alreadyMasked(value) ? match : `${keyName}${separator}\\"${tag(value)}\\"`)
  // `password=value` (also `DB_PASSWORD=`, `--password=`). `pwd=` is the shell's
  // working directory, not a secret, so it is not on this list.
  out = out.replace(/(?<![A-Za-z0-9])([A-Za-z0-9_.-]*(?:password|passwd|passphrase))(\s*=\s*)([^\s"'`\\&;,<>()[\]{}]{3,4096})/gi,
    (match, keyName: string, separator: string, value: string) =>
      alreadyMasked(value) || value.startsWith(ELLIPSIS) || PLACEHOLDER.test(value) ? match : `${keyName}${separator}${tag(value)}`)
  // `sk-...` API keys (OpenAI, Anthropic `sk-ant-...`, project keys): 20+ characters with a digit.
  out = out.replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    (match) => !hasDigit(match) || match.length > MAX_SECRET_CHARS ? match : `sk-${tag(match)}`)
  // Prefixes that are secrets by construction.
  out = out.replace(/(?<![A-Za-z0-9_])(gh[pousr]_)[A-Za-z0-9]{36,255}(?![A-Za-z0-9_])/g, (match, prefix: string) => `${prefix}${tag(match)}`)
  out = out.replace(/(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{40,255}(?![A-Za-z0-9_])/g, (match) => `github_pat_${tag(match)}`)
  out = out.replace(/(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/g, (match) => `glpat-${tag(match)}`)
  out = out.replace(/(?<![A-Za-z0-9-])(xox[abposr]-)[A-Za-z0-9-]{10,255}(?![A-Za-z0-9-])/g, (match, prefix: string) => `${prefix}${tag(match)}`)
  out = out.replace(/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g, (match) => `AIza${tag(match)}`)
  out = out.replace(/(?<![A-Z0-9])(AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, (match, prefix: string) => `${prefix}${tag(match)}`)
  return out
}

function maskVendorShapes(text: string, tag: Tag): string {
  if (typeof text !== "string") return text
  let out = ""
  let end = 0
  for (const token of findNativeSecretShapes(text)) {
    out += text.slice(end, token.start + token.prefixLength) + tag(text.slice(token.start, token.end))
    end = token.end
  }
  return end === 0 ? text : out + text.slice(end)
}

/** Which payload fields of which events are raw output, and therefore masked. */
function maskCodevalancheAgentEventWith(event: CodevalancheAgentEvent, maskText: (text: string) => string, plain: ReadonlySet<unknown>): CodevalancheAgentEvent {
  if (event.kind === "tool.stdout" || event.kind === "tool.stderr") {
    const payload = event.payload as { chunk?: unknown } | null
    if (!payload || typeof payload.chunk !== "string") return event
    const chunk = maskText(payload.chunk)
    return chunk === payload.chunk ? event : { ...event, payload: { ...payload, chunk } as CodevalancheAgentEvent["payload"] }
  }
  if (event.kind === "evidence.added") {
    const payload = event.payload as { kind?: unknown; content?: unknown; line?: unknown; contentMasked?: unknown } | null
    if (!payload) return event
    if ((payload.kind === "diff" || payload.kind === "artifact") && payload.contentMasked !== true && typeof payload.content === "string") {
      // CV-024: only a record that carries a clear secret changes (see the header).
      const content = maskText(payload.content)
      if (content === payload.content) return event
      const line = typeof payload.line === "string" ? maskText(payload.line) : payload.line
      return {
        ...event,
        payload: {
          ...payload,
          content,
          ...(payload.line === undefined ? {} : { line }),
          contentMasked: true,
          contentSha256: createHash("sha256").update(payload.content, "utf8").digest("hex"),
        } as CodevalancheAgentEvent["payload"],
      }
    }
    if (!plain.has(payload.kind)) return event
    const content = typeof payload.content === "string" ? maskText(payload.content) : payload.content
    const line = typeof payload.line === "string" ? maskText(payload.line) : payload.line
    if (content === payload.content && line === payload.line) return event
    return {
      ...event,
      payload: { ...payload, content, ...(payload.line === undefined ? {} : { line }) } as CodevalancheAgentEvent["payload"],
    }
  }
  return event
}

// ---------------------------------------------------------------------------
// The live overlay: what the desktop's own streams show while a run is live.
// ---------------------------------------------------------------------------

const LIVE_CELL = Symbol.for("codevalanche.agent.journalSecretMask.liveOriginals.v1")
/** Ample for the masked events of the runs a desktop shows at once; never a correctness bound. */
const LIVE_MAX_RUNS = 32
const LIVE_MAX_CHARS = 8 * 1024 * 1024
/** The final flush of a run's stream happens right after its terminal event. */
const LIVE_GRACE_MS = 2 * 60 * 1000
const TERMINAL_KINDS = new Set(["run.finished", "run.failed", "run.cancelled"])

type LiveRun = { originals: Map<number, { original: CodevalancheAgentEvent; persisted: string; chars: number }>; endedAt: number | null }
type LiveState = { runs: Map<string, LiveRun>; chars: number }
type LiveScope = typeof globalThis & { [LIVE_CELL]?: LiveState }

function liveState(): LiveState {
  const scope = globalThis as LiveScope
  return scope[LIVE_CELL] ??= { runs: new Map(), chars: 0 }
}

function dropLiveRun(state: LiveState, runId: string): void {
  const run = state.runs.get(runId)
  if (!run) return
  for (const entry of run.originals.values()) state.chars -= entry.chars
  state.runs.delete(runId)
}

function sweepLive(state: LiveState, nowMs: number): void {
  for (const [runId, run] of state.runs) {
    if (run.endedAt !== null && nowMs - run.endedAt > LIVE_GRACE_MS) dropLiveRun(state, runId)
  }
  while (state.runs.size > LIVE_MAX_RUNS || state.chars > LIVE_MAX_CHARS) {
    const oldest = state.runs.keys().next()
    if (oldest.done) break
    dropLiveRun(state, oldest.value)
  }
}

/**
 * Called by the store for every event it appends: remembers the original of an
 * event whose persisted copy was masked, and marks a run's end so its overlay
 * expires shortly after. Never throws into the append.
 */
export function observeCodevalancheAgentJournalMasking(
  original: CodevalancheAgentEvent,
  persisted: CodevalancheAgentEvent,
  nowMs: number = Date.now(),
): void {
  try {
    const state = liveState()
    if (original !== persisted) {
      const chars = JSON.stringify(original).length
      if (chars <= LIVE_MAX_CHARS) {
        let run = state.runs.get(original.runId)
        if (!run) {
          run = { originals: new Map(), endedAt: null }
          state.runs.set(original.runId, run)
        }
        const previous = run.originals.get(original.seq)
        if (previous) state.chars -= previous.chars
        run.originals.set(original.seq, { original, persisted: JSON.stringify(persisted), chars })
        state.chars += chars
      }
    }
    if (TERMINAL_KINDS.has(original.kind)) {
      const run = state.runs.get(original.runId)
      if (run) run.endedAt = nowMs
    }
    sweepLive(state, nowMs)
  } catch {
    // The overlay is a convenience for the screen; the journal append decides.
  }
}

/**
 * The desktop's live view of `events`: each event this process masked is shown
 * as it was produced, provided the journal still holds exactly the masked copy
 * this process wrote. Only the desktop's own run streams call this; the routes
 * the phone mirror reads never do.
 */
export function restoreCodevalancheAgentLiveOriginals(
  events: readonly CodevalancheAgentEvent[],
  nowMs: number = Date.now(),
): CodevalancheAgentEvent[] {
  const state = liveState()
  if (state.runs.size === 0) return [...events]
  sweepLive(state, nowMs)
  return events.map((event) => {
    const entry = state.runs.get(event.runId)?.originals.get(event.seq)
    if (!entry || entry.original.kind !== event.kind) return event
    return JSON.stringify(event) === entry.persisted ? entry.original : event
  })
}

/** Test seam: forget every remembered original. */
export function resetCodevalancheAgentLiveOriginalsForTests(): void {
  delete (globalThis as LiveScope)[LIVE_CELL]
}
