import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import { readCodevalancheAgentToolOutputText } from "./codevalancheAgentToolOutputText.ts"
import { readCodevalancheAssistantDeltaValue, type CodevalancheAssistantDelta } from "./codevalancheAgentRunAnswerText.ts"
import { parseCodevalancheAgentPlanEnvelope, type CodevalancheAgentPlan } from "./codevalancheAgentPlanEnvelope.ts"
import {
  readCodevalancheHarnessBackgroundWorkValue,
  readCodevalancheHarnessGenerationSpeedValue,
  readCodevalancheHarnessSteerDeliveredValue,
  readCodevalancheHarnessSteerPickedUpValue,
  readCodevalancheHarnessSteerWithdrawnValue,
  readCodevalancheHarnessTransportErrorValue,
  readCodevalancheHarnessWaitingValue,
  type CodevalancheHarnessBackgroundWork,
  type CodevalancheHarnessGenerationSpeed,
  type CodevalancheHarnessSteerDelivered,
  type CodevalancheHarnessSteerPickedUp,
  type CodevalancheHarnessTransportError,
  type CodevalancheHarnessWaiting,
} from "./codevalancheAgentHarnessTelemetry.ts"

type CodexCommandActivity =
  | { readonly phase: "output"; readonly itemId: string | null }
  | {
    readonly phase: "started" | "completed"
    readonly itemId: string | null
    readonly command: unknown
    readonly actions: unknown
    readonly status: unknown
    readonly exitCode: number | null
  }

type CodevalancheAgentChatSteerObservation =
  | { readonly kind: "delivered"; readonly record: CodevalancheHarnessSteerDelivered }
  | { readonly kind: "picked_up"; readonly record: CodevalancheHarnessSteerPickedUp }
  | { readonly kind: "echo"; readonly clientId: string; readonly itemId: string | null }

/** Facts used by the live chat row, decoded once and owned only by this event's caller. */
export type CodevalancheAgentChatStreamOutput = {
  readonly assistantDelta: CodevalancheAssistantDelta | null
  readonly transportError: CodevalancheHarnessTransportError | null
  readonly waiting: CodevalancheHarnessWaiting | null
  readonly backgroundWork: CodevalancheHarnessBackgroundWork | null
  readonly generationSpeed: CodevalancheHarnessGenerationSpeed | null
  readonly steerDelivered: CodevalancheHarnessSteerDelivered | null
  readonly steerPickedUp: CodevalancheHarnessSteerPickedUp | null
  readonly steerWithdrawn: { readonly runId: string; readonly messageId: string } | null
  readonly steer: CodevalancheAgentChatSteerObservation | null
  readonly plan: CodevalancheAgentPlan | null
  readonly command: CodexCommandActivity | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

const SEMANTIC_SCHEMAS = new Set(["codevalanche.harness_semantic_event.v1", "creator.harness_semantic_event.v1"])
const ECHO_EVENT_TYPES = new Set(["item/started", "item/completed", "item.started", "item.completed"])

/** Existing text guards are part of legacy replay behavior, including their precedence. */
export function decodeCodevalancheAgentChatOutputLine(
  line: string,
  steerRead: "all" | "unless_assistant_delta" | "none" = "all",
  decoded?: { value: unknown },
): CodevalancheAgentChatStreamOutput {
  let value: unknown = decoded?.value ?? null
  const trimmed = line.trim()
  if (!decoded && trimmed) {
    try { value = JSON.parse(trimmed) } catch { /* An unrecognized output line carries no facts. */ }
  }
  const parsed = asRecord(value)
  const assistantDelta = readCodevalancheAssistantDeltaValue(parsed)
  const transportError = readCodevalancheHarnessTransportErrorValue(parsed)
  const waiting = readCodevalancheHarnessWaitingValue(parsed)
  const backgroundWork = readCodevalancheHarnessBackgroundWorkValue(parsed)
  const generationSpeed = readCodevalancheHarnessGenerationSpeedValue(parsed)
  const steerDelivered = readCodevalancheHarnessSteerDeliveredValue(parsed)
  const steerPickedUp = readCodevalancheHarnessSteerPickedUpValue(parsed)
  const semantic = parsed && (parsed.schema === "codevalanche.harness_semantic_event.v1"
    || parsed.schema === "creator.harness_semantic_event.v1") && parsed.harnessId === "codex" ? parsed : null
  // Native command output historically accepts any non-null object, including arrays.
  const raw = semantic?.raw && typeof semantic.raw === "object"
    ? semantic.raw as Record<string, unknown> : null
  const item = asRecord(raw?.item)
  let steer: CodevalancheAgentChatSteerObservation | null = null
  // The live row never inspected steer metadata on a stdout delta. The standalone
  // steer reader did; its legacy coercions may throw, so keep that decision lazy.
  const readSteer = steerRead !== "none" && (steerRead !== "unless_assistant_delta" || !assistantDelta)
  if (readSteer && line.includes("harness_steer_delivered")) {
    if (steerDelivered) steer = { kind: "delivered", record: steerDelivered }
  } else if (readSteer && line.includes("harness_steer_picked_up")) {
    if (steerPickedUp) steer = { kind: "picked_up", record: steerPickedUp }
  } else if (readSteer && (line.includes("serMessage") || line.includes("ser_message")) && parsed
    && SEMANTIC_SCHEMAS.has(String(parsed.schema)) && parsed.harnessId === "codex"
    && ECHO_EVENT_TYPES.has(String(parsed.eventType))) {
    const echoedItem = asRecord(asRecord(parsed.raw)?.item)
    if (echoedItem && String(echoedItem.type ?? "").replace(/_/gu, "").toLowerCase() === "usermessage") {
      steer = { kind: "echo", clientId: typeof echoedItem.clientId === "string" ? echoedItem.clientId.trim() : "", itemId: typeof echoedItem.id === "string" && echoedItem.id ? echoedItem.id : null }
    }
  }
  let command: CodexCommandActivity | null = null
  if (semantic && raw) {
    if (semantic.eventType === "item/commandExecution/outputDelta") {
      command = { phase: "output", itemId: typeof raw.itemId === "string" ? raw.itemId : null }
    } else if (item && (item.type === "commandExecution" || item.type === "command_execution")
      && (semantic.eventType === "item/started" || semantic.eventType === "item/completed")) {
      command = {
        phase: semantic.eventType === "item/started" ? "started" : "completed",
        itemId: typeof item.id === "string" ? item.id : null,
        command: item.command, actions: item.commandActions, status: item.status,
        exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
      }
    }
  }
  return {
    assistantDelta,
    transportError, waiting, backgroundWork, generationSpeed, steerDelivered, steerPickedUp, steer,
    steerWithdrawn: readCodevalancheHarnessSteerWithdrawnValue(parsed),
    plan: line.includes("codevalanche.agent_plan.v1") ? parseCodevalancheAgentPlanEnvelope(parsed) : null,
    command,
  }
}

/** Marked evidence is output too; assistant deltas have always belonged to stdout alone. */
export function decodeCodevalancheAgentChatStreamEvent(
  event: CodevalancheAgentEvent,
  options: { readSteer?: boolean; decoded?: { value: unknown } } = {},
): CodevalancheAgentChatStreamOutput | null {
  const line = readCodevalancheAgentToolOutputText(event)
  if (!line) return null
  const output = decodeCodevalancheAgentChatOutputLine(line, options.readSteer === false
    ? "none" : event.kind === "tool.stdout" ? "unless_assistant_delta" : "all", options.decoded)
  return event.kind === "tool.stdout" ? output : { ...output, assistantDelta: null }
}
