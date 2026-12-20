import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"
import { createCodexOutputCoalescer } from "./codexOutputCoalescer.ts"
import {
  CODEVALANCHE_GENERATED_IMAGE_REF_KEY,
  isCodevalancheGeneratedImageItemType,
  projectCodevalancheHarnessSemanticEvent,
} from "./codevalancheDesktopHarnessSemanticEvent.ts"
import {
  resolveCodevalancheGeneratedImageStoreRoot,
  storeCodevalancheGeneratedImageSync,
  type CodevalancheGeneratedImageStoreResult,
} from "../codevalanche/workspace/workspaceProducedAttachments.ts"
import { isRecord, normalizeCodexItemTypeKey } from "./codexCliRunNotificationProjection.ts"
import { CodevalancheSecretTextStream } from "../agent/codevalancheSecretLikeTextStream.ts"
import { ownerSecretFrameBoundaries, redactSecretLikeJsonLines } from "../agent/codevalancheSecretLikeRedaction.ts"
import { CodexAssistantTextAssembly, CodexRawTextContext } from "./codexAssistantTextAssembly.ts"
import {
  CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_METHOD,
  encodeCodevalancheCodexSubagentThreadEvent,
} from "../agent/codevalancheAgentCodexSubagentThreadEvents.ts"

export function createCodexRunOutputCoalescer(input: {
  emit: CodevalancheAgentRunOwnerStreamEmitter
  streamedAnswer: { text: string; itemId: string | null }
  onEvidence: () => void
  onError: (error: unknown) => void
  knownSecrets?: readonly string[]
  /** The turn's first model output, once, as a code (run trace `first_token`). */
  onFirstModelOutput?: (source: CodexFirstModelOutputSource) => void
  /** #200: keeps a generated picture's bytes (default: the app's data folder). */
  storeGeneratedImage?: (base64: string) => CodevalancheGeneratedImageStoreResult
}) {
  const { emit, streamedAnswer } = input
  const storeGeneratedImage = input.storeGeneratedImage
    ?? ((base64: string) => storeCodevalancheGeneratedImageSync({ base64, root: resolveCodevalancheGeneratedImageStoreRoot() }))
  let firstModelOutputReported = false
  const observeFirstModelOutput = (method: string, params: unknown) => {
    if (firstModelOutputReported || !input.onFirstModelOutput) return
    const source = classifyCodexFirstModelOutput(method, params)
    if (!source) return
    firstModelOutputReported = true
    // A reporter: it may never take the run down with it.
    try { input.onFirstModelOutput(source) } catch { /* reporting only */ }
  }
  const assembly = new CodexAssistantTextAssembly(streamedAnswer)
  const contexts = new Map<string, { key: string; source: CodexRawTextContext; stream: CodevalancheSecretTextStream; itemId: string | null; threadId: unknown; turnId: unknown }>()
  const completed = new Map<CodexRawTextContext, ReturnType<CodevalancheSecretTextStream["edits"]>>()
  let safe: string | null = null
  const projectText = (text: string) => redactSecretLikeJsonLines(text, { knownSecrets: input.knownSecrets })
  const emitDelta = (itemId: string | null, text: string) => {
    if (!text) return
    let through = 0
    for (const end of [...ownerSecretFrameBoundaries(text), text.length]) {
      if (end > through) emit.stdout(`${JSON.stringify({ format: "codevalanche.assistant_delta.v1", source: "codex_app_server", itemId, text: text.slice(through, end), done: false })}\n`)
      through = end
    }
  }
  const finishContext = (context: (typeof contexts extends Map<string, infer T> ? T : never)) => {
    emitDelta(context.itemId, context.stream.finish())
    completed.set(context.source, context.stream.edits())
    context.stream.release()
    contexts.delete(context.key)
  }
  const projectVisibleParams = (method: string, params: unknown) => {
    if (!isRecord(params)) return params
    let result = params
    const change = (key: string) => {
      if (typeof result[key] !== "string") return
      const next = projectText(result[key] as string)
      if (next !== result[key]) result = { ...result, [key]: next }
    }
    if (method === "item/commandExecution/outputDelta") change("delta")
    for (const key of ["message", "explanation"]) change(key)
    const projectPlan = (steps: unknown[]) => steps.map(step => {
      if (!isRecord(step)) return step
      let projected = step
      for (const key of ["step", "text", "content", "title"]) if (typeof step[key] === "string") {
        const next = projectText(step[key] as string)
        if (next !== step[key]) projected = { ...projected, [key]: next }
      }
      return projected
    })
    if (Array.isArray(params.plan)) result = { ...result, plan: projectPlan(params.plan) }
    if (isRecord(params.item)) {
      let item = params.item
      const itemType = typeof item.type === "string" ? normalizeCodexItemTypeKey(item.type) : ""
      for (const key of ["text", "command", "aggregatedOutput", "query"]) if (typeof item[key] === "string") {
        const next = projectText(item[key] as string)
        if (next !== item[key]) item = { ...item, [key]: next }
      }
      for (const key of ["plan", "items", "todos"]) if ((key === "plan" || itemType === "plan" || itemType === "todolist") && Array.isArray(item[key])) item = { ...item, [key]: projectPlan(item[key] as unknown[]) }
      if (itemType === "commandexecution" && Array.isArray(item.commandActions)) item = { ...item, commandActions: item.commandActions.map(action => isRecord(action) && typeof action.command === "string" ? { ...action, command: projectText(action.command) } : action) }
      if (item !== params.item) result = { ...result, item }
    }
    if (isRecord(params.error)) {
      let error = params.error
      for (const key of ["message", "additionalDetails"]) if (typeof error[key] === "string") {
        const next = projectText(redactSecretLikeJsonLines(error[key] as string, { policy: "diagnostic", keyRule: true }))
        if (next !== error[key]) error = { ...error, [key]: next }
      }
      if (error !== params.error) result = { ...result, error }
    }
    return result
  }
    // Lot G — G2 (REL-03 Codex): the Claude route's rule. The first delta after
    // a quiet spell is written at once, then at most one batch per 100 ms (it
    // was a batch per 25 ms).
    const coalescer = createCodexOutputCoalescer({ windowMs: 100, leadingEdge: true, emit: (method, params) => {
      // 11 Oct 2026: a subagent's own thread, redacted like the turn's and kept
      // for its transcript only -- its own evidence line, never stdout, never a
      // root semantic event, never a boundary of the turn's answer.
      if (method === CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_METHOD) {
        if (!isRecord(params) || typeof params.method !== "string") return
        const visible = projectVisibleParams(params.method, params)
        emit.evidence({ kind: "stream_json", content: encodeCodevalancheCodexSubagentThreadEvent(isRecord(visible) ? visible : params) })
        input.onEvidence()
        return
      }
      // Lot G — G2 (REL-03 Codex): an answer delta's semantic line had no
      // reader, on stdout or in evidence. The Studio, run steps, recorded file
      // changes, verification and the projection read `item/completed` and
      // command output. Its only reader is the assistant-delta envelope below,
      // so a batch of answer text is one journal write instead of three.
      if (method !== "item/agentMessage/delta") {
        if (isRecord(params)) {
          const item = isRecord(params.item) ? params.item : null
          const eventThread = params.threadId ?? (isRecord(params.thread) ? params.thread.id : undefined)
          const eventTurn = params.turnId ?? (isRecord(params.turn) ? params.turn.id : undefined)
          for (const context of contexts.values()) {
            const sameThread = eventThread === undefined || eventThread === context.threadId
            const sameTurn = eventTurn === undefined || eventTurn === context.turnId
            if (sameThread && sameTurn && (method === "turn/completed" || method === "item/completed" && item?.type === "agentMessage" && item.id === context.itemId)) finishContext(context)
          }
        }
        const visibleParams = projectVisibleParams(method, params)
        const raw = { type: method, ...(isRecord(visibleParams) ? visibleParams : { params: visibleParams }) }
        const semantic = projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw })
        // #139 (12 Oct 2026): ONE journal write. This line was written twice, as
        // `tool.stdout` and as this evidence -- ~30% of the journal's new bytes
        // and one audit entry each. Readers of stdout lines take the marked
        // evidence (`readCodevalancheAgentToolOutputText`); evidence readers are unchanged.
        emit.evidence({ kind: "stream_json", content: JSON.stringify(semantic), stdoutLine: true })
        input.onEvidence()
      }
      // The answer as it is written, in the envelope the conversation reads
      // (`codevalanche.assistant_delta.v1`, the one the Claude CLI route
      // already streams). RETIRED HERE (lane MB, 24 Sep 2026): the bare delta
      // text written as its own chunk, which no reader understood — a Codex
      // answer stayed empty on screen until the whole run had finished (33 s
      // to 2 min on the owner's Sample Travel - West turns). Emitted from the
      // batch, so it is one write per batch and never ahead of its own event.
      if (method === "item/agentMessage/delta" && isRecord(params) && typeof params.delta === "string" && params.delta) {
        const deltaItemId = typeof params.itemId === "string" && params.itemId ? params.itemId : null
        const key = JSON.stringify([params.threadId ?? null, params.turnId ?? null, deltaItemId])
        let context = contexts.get(key)
        if (!context) {
          const source = new CodexRawTextContext()
          context = { key, source, stream: new CodevalancheSecretTextStream(source, input.knownSecrets ?? []), itemId: deltaItemId, threadId: params.threadId, turnId: params.turnId }
          contexts.set(key, context)
        }
        const start = assembly.append(context.source, params.delta, deltaItemId)
        safe = null
        emitDelta(deltaItemId, context.stream.push(start, params.delta))
      }
    }, onError: (error) => {
      input.onError(error)
    } })
    return {
      // Observed on arrival, before the 100 ms batch window: the trace times the model, not the batching.
      // #200: a generated picture's bytes are kept on arrival too, so no batch holds them.
      push: (method: string, params: unknown) => { observeFirstModelOutput(method, params); coalescer.push(method, keepCodexGeneratedImageOnce(params, storeGeneratedImage)) },
      flush: coalescer.flush,
      finish() { coalescer.flush(); for (const context of contexts.values()) finishContext(context) },
      safeAnswer() {
        this.finish()
        return safe ??= assembly.safe(completed)
      },
      dispose() { coalescer.dispose(); for (const context of contexts.values()) finishContext(context); this.safeAnswer(); contexts.clear(); completed.clear(); assembly.dispose() },
    }
}

/**
 * #200 (13 Oct 2026): THE JOURNAL KEEPS A REFERENCE, NOT THE PICTURE. An
 * `imageGeneration` item's base64 `result` (3.26 MB on the owner's turn) was
 * written into the run's journal, its live stream and its state. It is kept
 * once, as a file in the app's data folder, and the item carries the
 * reference instead (`codevalancheGeneratedImage`: id, type, size, sha256). A
 * picture refused (not an image, too large, unreadable) leaves `{ refused }`.
 * With no data folder, or a write that failed, the bytes stay where Codex put
 * them: nothing else holds them yet, and the turn's writer keeps them later.
 * The run's own (`item/*`) and a subagent's items alike; everything else passes as it came.
 */
export function keepCodexGeneratedImageOnce(
  params: unknown,
  store: (base64: string) => CodevalancheGeneratedImageStoreResult,
): unknown {
  if (!isRecord(params) || !isRecord(params.item) || !isCodevalancheGeneratedImageItemType(params.item.type)) return params
  const { result, ...item } = params.item
  if (typeof result !== "string" || !result) return params
  let stored: CodevalancheGeneratedImageStoreResult
  try {
    stored = store(result)
  } catch {
    return params
  }
  if (!stored.ok && (stored.reason === "not_configured" || stored.reason === "write_failed")) return params
  return { ...params, item: { ...item, [CODEVALANCHE_GENERATED_IMAGE_REF_KEY]: stored.ok ? stored.ref : { refused: stored.reason } } }
}

export type CodexFirstModelOutputSource = "text_delta" | "reasoning_delta" | "output_item" | "tool_call"

/**
 * Whether a root-thread app-server notification is the model producing
 * something: an answer or reasoning delta, or an item the model started or
 * finished (its message, its reasoning or plan, a tool call). The echo of the
 * person's own message and the turn's bookkeeping (a compaction) are not.
 */
function classifyCodexFirstModelOutput(method: string, params: unknown): CodexFirstModelOutputSource | null {
  if (method === "item/agentMessage/delta") return "text_delta"
  if (/^item\/reasoning\/[A-Za-z]*[Dd]elta$/u.test(method)) return "reasoning_delta"
  // An item seen only at its completion (no `item/started`, no deltas) is still the model's output.
  if ((method !== "item/started" && method !== "item/completed") || !isRecord(params) || !isRecord(params.item) || typeof params.item.type !== "string") return null
  const itemType = normalizeCodexItemTypeKey(params.item.type)
  if (itemType === "agentmessage" || itemType === "reasoning" || itemType === "plan" || itemType === "todolist") return "output_item"
  return itemType === "commandexecution" || itemType === "filechange" || itemType === "websearch" || itemType.endsWith("toolcall")
    ? "tool_call"
    : null
}
