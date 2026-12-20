import type {
  CodevalancheDesktopLocalAiInvocationDelta,
  CodevalancheDesktopLocalAiInvocationResult,
  CodevalancheDesktopLocalAiInvocationUsage,
  CodevalancheDesktopLocalAiProvider,
} from "./codevalancheDesktopLocalAiInvocation.ts"
import {
  buildTextModelProviderFailure,
  formatTextModelProviderResponseFailure,
  type TextModelProviderResponseCauseCode,
} from "../../ai/textModelProviderError.ts"
import { parseCodevalancheProviderReportedUsage } from "../../ai/codevalancheProviderCapabilityRegistry.ts"
import {
  assertCodevalancheDesktopLocalEngineWireDialectHandled,
  readCodevalancheDesktopLocalEngineWireDialect,
} from "./codevalancheDesktopLocalEngineWireDialect.ts"
import type { CodevalancheProviderDriverId } from "../../ai/providerIdentity.ts"
import { readStringField } from "../../ai/textModelUsage.ts"

export const DEFAULT_LOCAL_AI_FIRST_CHUNK_TIMEOUT_MS = 20_000
const DEFAULT_LOCAL_AI_INTER_TOKEN_TIMEOUT_MS = 60_000

type CodevalancheDesktopLocalAiDiagnosticsBuilder = (
  requestedModelId: string,
  body: unknown,
  capture: "response" | "post_invocation",
) => Record<string, unknown> | null

type CodevalancheDesktopLocalAiProviderTokenUsage = Omit<
  CodevalancheDesktopLocalAiInvocationUsage,
  "providerRequestId"
>

type CodevalancheDesktopLocalAiParsedStreamDelta = CodevalancheDesktopLocalAiInvocationDelta & {
  streamEnded?: boolean
  providerRequestId?: string
  topLevelUsage?: CodevalancheDesktopLocalAiProviderTokenUsage
  selectedChoiceUsage?: CodevalancheDesktopLocalAiProviderTokenUsage
}

/**
 * Token accounting for a creator-local terminal FRAME, read through the
 * provider capability kernel's parser door rather than by a transport-private
 * reader.
 *
 * The counts, and the four fail-closed rules that produce them, now live in
 * `lib/ai/providers/codevalancheLocalCapabilitySpi.ts`: an explicit 0 is a
 * measurement and survives as 0, a missing or invalid count stays `null`
 * rather than becoming 0, a total is derived only when both sides are known,
 * and a reported total that contradicts its own parts is dropped instead of
 * being believed or quietly corrected. Only those three counts are read — the
 * rest of the engine's metrics stay out of the public boundary.
 *
 * This function takes the whole terminal frame, not its `metrics` sub-record,
 * because the door's contract is "the family's own wire payload": the parser
 * that decides what a Codevalanche Local frame reports must be able to see the
 * frame. Both callers — the buffered `/api/chat` body and the streamed
 * `done: true` frame — hand it the same record, so ONE door call covers the
 * family and the buffered-vs-streamed divergence that cost Anthropic a 251x
 * input disagreement cannot open here.
 *
 * BEHAVIOR NOTE (deliberate, fail-closed direction): a frame carrying a
 * `metrics` record whose every count is missing or invalid used to publish a
 * usage row of three nulls; the door downgrades it to no usage at all, because
 * the kernel's law is that a reported result naming no token is "the provider
 * said nothing", never "the provider said zero". The published ledger row is
 * unchanged either way — `buildLocalTextModelUsage` reads `source:
 * "unavailable"` for both — so this is a boundary tightening, not a product
 * change.
 */
export function readCodevalancheLocalTerminalUsageMetrics(
  frame: unknown,
  modelId: string,
): CodevalancheDesktopLocalAiProviderTokenUsage | null {
  const parsed = parseCodevalancheProviderReportedUsage("creator-local", {
    modelId,
    payload: frame,
  })
  if (parsed.status !== "reported") return null
  return {
    inputTokens: parsed.usage.inputTokens,
    outputTokens: parsed.usage.outputTokens,
    totalTokens: parsed.usage.totalTokens,
  }
}

/**
 * Which CATALOG driver identity a local transport provider's usage is booked
 * under.
 *
 * Deliberately the same mapping the failure taxonomy already uses
 * (`LOCAL_PROVIDER_FAILURE_DRIVER_IDS`, below), and for the same reason:
 * `llama-server` is an ENGINE reached over the OpenAI-compatible wire, not a
 * user-selectable catalog provider, so its tokens belong to the identity its
 * failures already carry. It is declared separately rather than reused so that
 * "whose usage is this" and "whose failure is this" can be answered
 * differently if they ever must, without one silently redefining the other.
 *
 * Declared once, exhaustively: a new local transport provider cannot compile
 * until it says which catalog identity its tokens are booked under.
 */
const LOCAL_PROVIDER_USAGE_DRIVER_IDS = {
  "creator-local": "creator-local",
  "llama-server": "openai-compatible-local",
  lmstudio: "lmstudio",
  "openai-compatible-local": "openai-compatible-local",
} as const satisfies Record<CodevalancheDesktopLocalAiProvider, CodevalancheProviderDriverId>

/**
 * Token accounting for ONE OpenAI-compatible usage record, read through the
 * provider capability kernel's parser door.
 *
 * The caller supplies the usage record already SELECTED from its nesting
 * (`record.usage` or `choices[0].usage`) — see the parser module's comment for
 * why that selection stays in the transport. Both the buffered body and every
 * streamed frame come through here, so the family has ONE reading on both
 * paths and the buffered-vs-streamed divergence that cost Anthropic a 251x
 * input disagreement cannot open.
 *
 * Returns a three-count record, never null, because the callers use the
 * PRESENCE of the `usage` key — not the readability of its contents — to
 * decide whether the server reported usage at all. An unreadable record
 * therefore yields three nulls here and is collapsed by the callers' own
 * "identity or counts" test, exactly as before the migration.
 *
 * There is NO fallback reader behind this door any more. The previous commit
 * carried one, narrowly scoped to `absent`/`unmigrated-provider`, because this
 * transport is shared by driver ids that migrate one commit at a time and
 * `openai-compatible-local` had no SPI yet. Every local transport provider now
 * maps to a MIGRATED family (`llama-server` books its tokens under the generic
 * localhost driver, above), so the bridge is dead code and is gone: an
 * `absent` from the door is a real answer, and re-reading the payload behind
 * it would silently undo every fail-closed downgrade the door makes.
 */
export function readLocalOpenAiCompatibleUsageCounts(
  provider: CodevalancheDesktopLocalAiProvider,
  usageRecord: unknown,
  modelId: string,
): CodevalancheDesktopLocalAiProviderTokenUsage {
  const parsed = parseCodevalancheProviderReportedUsage(LOCAL_PROVIDER_USAGE_DRIVER_IDS[provider], {
    modelId,
    payload: { usage: usageRecord },
  })
  if (parsed.status !== "reported") {
    return { inputTokens: null, outputTokens: null, totalTokens: null }
  }
  return {
    inputTokens: parsed.usage.inputTokens,
    outputTokens: parsed.usage.outputTokens,
    totalTokens: parsed.usage.totalTokens,
  }
}

export function createCodevalancheDesktopLocalAiFetchAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal?: AbortSignal
  readonly timedOut: boolean
  readonly timeoutMs: number
  clearDeadline: () => void
  dispose: () => void
} {
  if ((!timeoutMs || timeoutMs <= 0) && !signal) {
    return {
      get timedOut() {
        return false
      },
      timeoutMs,
      clearDeadline() {},
      dispose() {},
    }
  }

  const controller = new AbortController()
  let timedOut = false
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  const abortFromCaller = () => controller.abort()
  if (signal) {
    if (signal.aborted) {
      controller.abort()
    } else {
      signal.addEventListener("abort", abortFromCaller, { once: true })
    }
  }
  if (timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  }

  const clearDeadline = () => {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    timeoutHandle = null
  }
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut
    },
    timeoutMs,
    clearDeadline,
    dispose() {
      clearDeadline()
      if (signal) signal.removeEventListener("abort", abortFromCaller)
    },
  }
}

export async function parseCodevalancheDesktopLocalAiStreamingResponse(
  response: { body?: ReadableStream<Uint8Array> | null },
  provider: CodevalancheDesktopLocalAiProvider,
  requestedModelId: string,
  captureDiagnostics: boolean,
  buildDiagnosticsSnapshot: CodevalancheDesktopLocalAiDiagnosticsBuilder,
  onDelta?: (delta: CodevalancheDesktopLocalAiInvocationDelta) => void,
  firstChunkTimeoutMs = DEFAULT_LOCAL_AI_FIRST_CHUNK_TIMEOUT_MS,
  interTokenTimeoutMs = DEFAULT_LOCAL_AI_INTER_TOKEN_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<CodevalancheDesktopLocalAiInvocationResult | null> {
  const reader = response.body?.getReader()
  if (!reader) return null

  const decoder = new TextDecoder()
  let buffer = ""
  let text = ""
  let reasoningText = ""
  let sawChunk = false
  let terminalMarkerObserved = false
  let malformedOutput = false
  let diagnostics: Record<string, unknown> | null = null
  let providerRequestId: string | null = null
  let topLevelUsage: CodevalancheDesktopLocalAiProviderTokenUsage | null = null
  let selectedChoiceUsage: CodevalancheDesktopLocalAiProviderTokenUsage | null = null
  const abortResponse = (): CodevalancheDesktopLocalAiInvocationResult => {
    // Stop owns this reader only. Do not wait for a remote cleanup handshake
    // or touch the engine shared by other conversations.
    void reader.cancel(signal?.reason).catch(() => undefined)
    reader.releaseLock?.()
    return { ok: false, text, error: "Local AI stream aborted" }
  }

  stream: while (true) {
    if (signal?.aborted) {
      return abortResponse()
    }
    const read = await readCodevalancheDesktopLocalAiStreamChunk(
      reader,
      sawChunk ? interTokenTimeoutMs : firstChunkTimeoutMs,
      signal,
    )
    if (signal?.aborted || "aborted" in read) {
      return abortResponse()
    }
    if ("timedOut" in read) {
      await reader.cancel().catch(() => undefined)
      if (sawChunk) {
        return {
          ok: false,
          text,
          error: `Local AI stream timed out waiting for the next response chunk after ${interTokenTimeoutMs}ms`,
        }
      }
      return {
        ok: false,
        text,
        error: `Local AI stream timed out waiting for the first response chunk after ${firstChunkTimeoutMs}ms`,
      }
    }
    if (read.done) break
    buffer += decoder.decode(read.value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() || ""
    for (const line of lines) {
      if (signal?.aborted) return abortResponse()
      const parsed = parseCodevalancheDesktopLocalAiStreamLine(
        line,
        provider,
        requestedModelId,
        buildDiagnosticsSnapshot,
      )
      if (!parsed) continue
      if ("malformed" in parsed) {
        malformedOutput = true
        continue
      }
      sawChunk = true
      if (parsed.done) terminalMarkerObserved = true
      if (parsed.streamEnded) {
        // The protocol terminal can precede HTTP EOF. Usage frames before it
        // have already been consumed; do not wait for a transport idle timeout.
        buffer = ""
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
        break stream
      }
      if (parsed.providerRequestId) providerRequestId = parsed.providerRequestId
      if (parsed.topLevelUsage) topLevelUsage = parsed.topLevelUsage
      if (parsed.selectedChoiceUsage) selectedChoiceUsage = parsed.selectedChoiceUsage
      if (captureDiagnostics && parsed.diagnostics) diagnostics = parsed.diagnostics
      if (parsed.error) {
        await reader.cancel().catch(() => undefined)
        return {
          ok: false,
          text,
          error: parsed.error,
          ...(diagnostics ? { diagnostics } : {}),
        }
      }
      if (parsed.reasoningText) {
        reasoningText += parsed.reasoningText
      }
      if (parsed.text || parsed.reasoningText) {
        text += parsed.text
        onDelta?.({
          text: parsed.text,
          ...(parsed.reasoningText ? { reasoningText: parsed.reasoningText } : {}),
          done: false,
        })
      }
    }
  }

  buffer += decoder.decode()
  const trailing = parseCodevalancheDesktopLocalAiStreamLine(
    buffer,
    provider,
    requestedModelId,
    buildDiagnosticsSnapshot,
  )
  if (trailing) {
    if ("malformed" in trailing) {
      malformedOutput = true
    } else {
      sawChunk = true
      if (trailing.done) terminalMarkerObserved = true
      if (trailing.providerRequestId) providerRequestId = trailing.providerRequestId
      if (trailing.topLevelUsage) topLevelUsage = trailing.topLevelUsage
      if (trailing.selectedChoiceUsage) selectedChoiceUsage = trailing.selectedChoiceUsage
      if (captureDiagnostics && trailing.diagnostics) diagnostics = trailing.diagnostics
      if (trailing.error) {
        return {
          ok: false,
          text,
          error: trailing.error,
          ...(diagnostics ? { diagnostics } : {}),
        }
      }
      if (trailing.reasoningText) {
        reasoningText += trailing.reasoningText
      }
      if (trailing.text || trailing.reasoningText) {
        text += trailing.text
        onDelta?.({
          text: trailing.text,
          ...(trailing.reasoningText ? { reasoningText: trailing.reasoningText } : {}),
          done: false,
        })
      }
    }
  }

  if (malformedOutput) {
    return buildLocalProviderResponseFailure(
      provider,
      "malformed_json",
      text,
      diagnostics,
    )
  }
  if (!sawChunk) {
    return buildLocalProviderResponseFailure(
      provider,
      "empty_response",
      text,
      diagnostics,
    )
  }
  if (!terminalMarkerObserved) {
    return buildLocalProviderResponseFailure(
      provider,
      "invalid_response",
      text,
      diagnostics,
    )
  }
  if (signal?.aborted) return abortResponse()
  onDelta?.({ text: "", done: true })
  const hasText = text.trim().length > 0
  // A generation is "reasoning only" when the model demonstrably produced
  // reasoning and no answer. `trim()` is the fail-closed direction: the cause
  // code ASSERTS the model reasoned, and whitespace cannot substantiate that,
  // so blank reasoning falls back to the weaker but still-true
  // `empty_response` rather than upgrading a nothing into a claim.
  const hasReasoning = reasoningText.trim().length > 0
  const reportedUsage = topLevelUsage ?? selectedChoiceUsage
  const usage = reportedUsage || providerRequestId !== null
    ? {
        providerRequestId,
        inputTokens: reportedUsage?.inputTokens ?? null,
        outputTokens: reportedUsage?.outputTokens ?? null,
        totalTokens: reportedUsage?.totalTokens ?? null,
      }
    : null
  if (hasText) {
    return {
      ok: true,
      text,
      error: null,
      ...(reasoningText ? { reasoningText } : {}),
      ...(usage ? { usage } : {}),
      ...(diagnostics ? { diagnostics } : {}),
    }
  }
  // No answer to show. The user must not receive a blank turn, and must not be
  // told the provider returned nothing when it returned a full generation —
  // that sentence was measurably false on gemma-4-12B (400 completion tokens,
  // zero characters). The typed condition now names what actually happened, and
  // carries the reasoning so a surface can explain the empty answer rather than
  // present emptiness as the engine's output.
  return buildLocalProviderResponseFailure(
    provider,
    hasReasoning ? "reasoning_only_response" : "empty_response",
    text,
    diagnostics,
    reasoningText,
  )
}

async function readCodevalancheDesktopLocalAiStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array> | { timedOut: true } | { aborted: true }> {
  if (signal?.aborted) {
    return { aborted: true }
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  const abortListenerCleanup: { remove?: () => void } = {}
  try {
    const race: Array<Promise<ReadableStreamReadResult<Uint8Array> | { timedOut: true } | { aborted: true }>> = [
      reader.read(),
    ]
    if (timeoutMs > 0) {
      race.push(new Promise<{ timedOut: true }>((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
      }))
    }
    if (signal) {
      race.push(new Promise<{ aborted: true }>((resolve) => {
        const onAbort = () => resolve({ aborted: true })
        signal.addEventListener("abort", onAbort, { once: true })
        abortListenerCleanup.remove = () => signal.removeEventListener("abort", onAbort)
      }))
    }
    return await Promise.race(race)
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    abortListenerCleanup.remove?.()
  }
}

function parseCodevalancheDesktopLocalAiStreamLine(
  line: string,
  provider: CodevalancheDesktopLocalAiProvider,
  requestedModelId: string,
  buildDiagnosticsSnapshot: CodevalancheDesktopLocalAiDiagnosticsBuilder,
): CodevalancheDesktopLocalAiParsedStreamDelta | { malformed: true } | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed === "data: [DONE]" || trimmed === "[DONE]") {
    return trimmed.includes("[DONE]") ? { text: "", done: true, streamEnded: true } : null
  }
  const jsonText = trimmed.startsWith("data: ") ? trimmed.slice("data: ".length).trim() : trimmed
  if (!jsonText || jsonText === "[DONE]") return { text: "", done: true, ...(jsonText === "[DONE]" ? { streamEnded: true } : {}) }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return { malformed: true }
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
  if (!record) return { malformed: true }
  if (typeof record.error === "string" && record.error.trim()) {
    return { text: "", done: record.done === true, error: record.error.trim() }
  }

  // WIRE-DIALECT decision, read from the declaration rather than from the
  // provider-id literal: a stream FRAME's shape belongs to the dialect. The
  // codevalanche-native frame is `{ message: { content }, done }`; the
  // OpenAI-compatible one is `{ choices: [{ delta }] }`. A second
  // codevalanche-native speaker reads with this parser, not with the other one.
  const dialect = readCodevalancheDesktopLocalEngineWireDialect(provider)
  if (dialect === "codevalanche-native") {
    const message = record.message && typeof record.message === "object" && !Array.isArray(record.message)
      ? record.message as Record<string, unknown>
      : null
    const text = typeof message?.content === "string" ? message.content : ""
    const reasoningText = typeof message?.reasoning_content === "string"
      ? message.reasoning_content
      : ""
    const done = record.done === true
    const diagnostics = done
      ? buildDiagnosticsSnapshot(requestedModelId, record, "response")
      : null
    // Token accounting is read from the metrics the engine measured and is
    // published regardless of whether diagnostics were asked for: usage is a
    // boundary fact, diagnostics are an opt-in extra.
    const topLevelUsage = done
      ? readCodevalancheLocalTerminalUsageMetrics(record, requestedModelId)
      : null
    return {
      text,
      ...(reasoningText ? { reasoningText } : {}),
      done,
      diagnostics,
      ...(topLevelUsage ? { topLevelUsage } : {}),
    }
  }

  if (dialect !== null && dialect !== "openai-compatible") {
    assertCodevalancheDesktopLocalEngineWireDialectHandled(dialect, "parseCodevalancheDesktopLocalAiStreamLine")
  }
  // openai-compatible, and an id this build declares no dialect for — which
  // reached this same branch before the dialect was declared and still does.
  const choice = Array.isArray(record.choices) && record.choices[0] && typeof record.choices[0] === "object"
    ? record.choices[0] as Record<string, unknown>
    : null
  const delta = choice?.delta && typeof choice.delta === "object" && !Array.isArray(choice.delta)
    ? choice.delta as Record<string, unknown>
    : null
  const message = choice?.message && typeof choice.message === "object" && !Array.isArray(choice.message)
    ? choice.message as Record<string, unknown>
    : null
  const text = typeof delta?.content === "string"
    ? delta.content
    : typeof message?.content === "string"
      ? message.content
      : ""
  // Read, but kept off the answer channel. gemma-4-12B — in Codevalanche's own
  // catalog — puts its entire generation here, so NOT reading it turned a
  // 400-completion-token answer into "the provider returned an empty response".
  // Promoting it into `text` would be the opposite error: moonshot's runtime
  // and the OpenAI streaming reader both pin that reasoning is never displayed
  // as the answer, and a transport must not be the one place that disagrees.
  const reasoningText = typeof delta?.reasoning_content === "string"
    ? delta.reasoning_content
    : typeof message?.reasoning_content === "string"
      ? message.reasoning_content
      : ""
  const topLevelUsage = hasOwnProperty(record, "usage")
    ? readLocalOpenAiCompatibleUsageCounts(provider, record.usage, requestedModelId)
    : undefined
  const selectedChoiceUsage = hasOwnProperty(choice, "usage")
    ? readLocalOpenAiCompatibleUsageCounts(provider, choice!.usage, requestedModelId)
    : undefined
  const providerRequestId = readStringField(record, ["id", "response_id"])
  return {
    text,
    ...(reasoningText ? { reasoningText } : {}),
    done: typeof choice?.finish_reason === "string" && choice.finish_reason.length > 0,
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(topLevelUsage ? { topLevelUsage } : {}),
    ...(selectedChoiceUsage ? { selectedChoiceUsage } : {}),
  }
}

function hasOwnProperty(record: Record<string, unknown> | null, key: string): boolean {
  return record !== null && Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * Which catalog driver id names a local provider in the provider-failure
 * taxonomy. The taxonomy is keyed on `CodevalancheProviderDriverId`, and
 * `llama-server` has no catalog row: it is not a user-selectable provider, it
 * is a second self-managed ENGINE reached over the OpenAI-compatible wire this
 * client already drives (see `LLAMA_SERVER_TRANSPORT_PROVIDER_ID`). It
 * therefore reports wire-level parse failures under that transport family
 * rather than under an id no catalog, receipt or usage ledger would recognise.
 *
 * Declared once, exhaustively: a new local provider cannot compile until it
 * says which catalog identity its failures carry.
 */
const LOCAL_PROVIDER_FAILURE_DRIVER_IDS = {
  "creator-local": "creator-local",
  "llama-server": "openai-compatible-local",
  lmstudio: "lmstudio",
  "openai-compatible-local": "openai-compatible-local",
} as const satisfies Record<CodevalancheDesktopLocalAiProvider, CodevalancheProviderDriverId>

function buildLocalProviderResponseFailure(
  provider: CodevalancheDesktopLocalAiProvider,
  causeCode: TextModelProviderResponseCauseCode,
  text: string,
  diagnostics: Record<string, unknown> | null,
  reasoningText = "",
): CodevalancheDesktopLocalAiInvocationResult {
  const driverId = LOCAL_PROVIDER_FAILURE_DRIVER_IDS[provider]
  return {
    ok: false,
    text,
    error: formatTextModelProviderResponseFailure(driverId, causeCode),
    providerFailure: buildTextModelProviderFailure(driverId, causeCode),
    ...(reasoningText ? { reasoningText } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  }
}
