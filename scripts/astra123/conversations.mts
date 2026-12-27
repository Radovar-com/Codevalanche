import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CorpusSource } from "./corpus-sources.mts"

export type Conversation = {
  id: string; provider: "codex" | "claude" | "local"; provenance: "semi-synthetic" | "recorded-anonymized" | "test-derived"
  scenarios: string[]; sources: string[]; nativeFrames: Record<string, unknown>[]; events: CodevalancheAgentEvent[]
  recording?: { officialCliVersion: string; attestation: "official-cli-human-login"; anonymization: "structural-allowlist-v1"; sourceSha256: string }
}
const EPOCH = Date.UTC(2026, 9, 1)
export function createConversation(id: string, provider: Conversation["provider"], frames: Record<string, unknown>[], scenarios: string[], sources: string[] = []): Conversation {
  const events: CodevalancheAgentEvent[] = []
  const append = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => events.push({ v: 1, payloadV: 1, runId: id, seq: events.length + 1, ts: new Date(EPOCH + events.length * 1000).toISOString(), kind, payload })
  const binding = { toolCallId: `${id}-native`, capabilityId: "external_agent.run", providerId: "external-agent" }
  append("run.started", { actor: { id: "fixture-user", kind: "local_user" }, workspace: { id: "fixture-workspace", rootRef: "local:/fixture", conversationId: id }, permissionSnapshot: [], engine: { selectedModelId: provider === "local" ? "fixture-local" : `fixture-${provider}`, source: "manual", modelChoice: { connectionId: "fixture", driverId: provider === "claude" ? "claude-code" : "codex", modelId: "fixture", harnessId: provider === "claude" ? "claude-code" : "codex" } } })
  append("tool.requested", { ...binding, input: { prompt: "Replay fixture", workspaceRoot: "/fixture" }, cancelPolicy: "interrupt" })
  append("tool.started", { ...binding, startedAt: events[0].ts })
  for (const frame of frames) {
    if (frame.format === "codevalanche.assistant_delta.v1") append("tool.stdout", { ...binding, chunk: JSON.stringify(frame) })
    else {
      const value = adaptNativeFrame(frame)
      append("evidence.added", { ...binding, kind: "stream_json", content: JSON.stringify(value), stdoutLine: true })
    }
  }
  if (scenarios.includes("resume")) {
    append("run.checkpointed", { checkpointId: `${id}-checkpoint`, reason: "fixture resume boundary" })
    append("tool.stdout", { ...binding, chunk: JSON.stringify({ format: "codevalanche.assistant_delta.v1", text: " Resumed.", done: false, itemId: "answer-resumed" }) })
  }
  if (scenarios.includes("error")) {
    append("tool.failed", { ...binding, error: { code: "fixture_error", message: scenarios.includes("recorded-anonymized") ? "Recorded provider failure." : "Fixture transport error", retryable: true } })
    append("run.failed", { reason: scenarios.includes("recorded-anonymized") ? "Recorded provider failure." : "Fixture transport error" })
  } else if (scenarios.includes("stop")) {
    append("run.cancel.requested", { reason: "user" })
    append("run.cancelled", { reason: "user" })
  } else if (!scenarios.includes("incomplete")) {
    append("tool.exited", { ...binding, exitCode: 0 })
    append("tool.resolved", { ...binding, output: { assistantMessage: scenarios.includes("recorded-anonymized") ? "[anonymized]" : "Fixture complete.", changedPaths: [], changedFiles: [], changedFileDiffs: [] } })
    append("run.finished", { reason: "completed" })
  }
  return { id, provider, provenance: "semi-synthetic", scenarios, sources, nativeFrames: frames, events }
}
/** A fixed schedule combines source-level frames; none are real model conversations. */
export function generateConversations(sources: CorpusSource[], count = 330): Conversation[] {
  if (count < 300) throw new Error("minimum_300")
  const slots = Array.from({ length: count }, () => ({ frames: [] as Record<string, unknown>[], sources: [] as string[] }))
  let index = 0
  for (const source of sources) {
    if (source.excludedReason) continue
    const target = slots[index++ % count]
    target.sources.push(source.source)
    for (const frame of [...source.frames, ...source.reconstructed]) target.frames.push(frame.value)
  }
  return slots.map(conversationForSlot)
}

/** One conversation for each source recorded after the first bank, so the conversations before it stay as they are. */
export function generateAddedConversations(sources: CorpusSource[], first = 330): Conversation[] {
  return sources.filter(source => !source.excludedReason).map((source, index) => conversationForSlot({
    frames: [...source.frames, ...source.reconstructed].map(frame => frame.value), sources: [source.source],
  }, first + index))
}

function conversationForSlot(slot: { frames: Record<string, unknown>[]; sources: string[] }, index: number): Conversation {
  const provider = (["codex", "claude", "local"] as const)[index % 3]
  const scheduledScenario = ["tools", "error", "stop", "limit", "resume", "large_3mb"][Math.floor(index / 3) % 6]
  const scenario = scheduledScenario === "large_3mb" && index >= 18 ? "resume" : scheduledScenario
  const text = scenario === "large_3mb" ? "L".repeat(3 * 1024 * 1024) : `Fixture answer ${index}.`
  const frames: Record<string, unknown>[] = provider === "claude" ? [
    { type: "system", subtype: "init", session_id: `session-${index}`, cwd: "/fixture" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: `call-${index}`, name: "Bash", input: { command: "printf fixture" } }] }, parent_tool_use_id: null },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `call-${index}`, content: "fixture", is_error: scenario === "error" }] } },
    { type: "assistant", message: { content: [{ type: "text", text }] }, parent_tool_use_id: null },
  ] : [
    { method: "thread/started", params: { thread: { id: `thread-${index}` } } },
    { method: "item/started", params: { item: { id: `command-${index}`, type: "commandExecution", command: "printf fixture", status: "inProgress" } } },
    { method: "item/commandExecution/outputDelta", params: { itemId: `command-${index}`, delta: "fixture" } },
    { method: "item/completed", params: { item: { id: `command-${index}`, type: "commandExecution", command: "printf fixture", status: "completed", exitCode: 0 } } },
    { method: "item/agentMessage/delta", params: { itemId: `answer-${index}`, delta: text } },
  ]
  frames.push(...slot.frames)
  if (scenario === "limit") frames.push(provider === "claude" ? { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: 1791000000 } } : { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1791000000 } } } })
  frames.push({ format: "codevalanche.assistant_delta.v1", text: scenario === "large_3mb" ? text : ` Answer ${index}.`, done: false, itemId: `answer-${index}` })
  return createConversation(`semi-${String(index + 1).padStart(4, "0")}`, provider, frames, ["tools", scenario], slot.sources)
}

function adaptNativeFrame(frame: Record<string, unknown>): Record<string, unknown> {
  const semantic = (eventType: string, raw: unknown) => ({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType, raw })
  if (typeof frame.method === "string") return semantic(frame.method, frame.params ?? {})
  if (typeof frame.type === "string" && /^(?:thread|turn|item|account)[/.]/u.test(frame.type)) return semantic(frame.type, frame)
  const payload = frame.payload && typeof frame.payload === "object" ? frame.payload as Record<string, unknown> : null
  if (payload && frame.type === "session_meta") return semantic("thread/started", { thread: { id: payload.session_id ?? payload.id } })
  if (payload && frame.type === "event_msg") {
    const methods: Record<string, string> = { task_started: "turn/started", task_complete: "turn/completed", item_completed: "item/completed", token_count: "thread/tokenUsage/updated" }
    if (typeof payload.type === "string" && methods[payload.type]) return semantic(methods[payload.type], payload)
    if (payload.type === "agent_message" || payload.type === "user_message") return semantic("item/completed", { item: { id: "fixture-rollout-message", type: payload.type === "agent_message" ? "agentMessage" : "userMessage", text: payload.message } })
  }
  if (payload && frame.type === "response_item" && payload.type === "message") {
    const text = Array.isArray(payload.content) ? payload.content.map(part => part && typeof part === "object" ? String((part as Record<string, unknown>).text ?? "") : "").join("") : ""
    return semantic("item/completed", { item: { id: payload.id ?? "fixture-rollout-response", type: payload.role === "assistant" ? "agentMessage" : "userMessage", text } })
  }
  if (payload && frame.type === "token_usage_record") return semantic("thread/tokenUsage/updated", payload)
  return frame
}
