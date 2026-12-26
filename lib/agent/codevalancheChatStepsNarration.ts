import { readCodevalancheAgentRunNotice, type CodevalancheAgentRunNarration } from "./codevalancheAgentRunStepModel.ts"

/** One narration row while the turn is still being folded (`codevalancheChatStepsState.ts`). */
export type MutableNarration = {
  id: string
  kind: CodevalancheAgentRunNarration["kind"]
  /** Raw text; bounded and redacted when presented. */
  text: string
  /** A steer's own message id (from the delivery record or the harness's echo), to join the two. */
  messageId: string | null
  beforeStepId: string | null
  runLimit?: CodevalancheAgentRunNarration["runLimit"] // UPF 1.5: a run-limit warning's fields
  notice?: CodevalancheAgentRunNarration["notice"] // 1.1.90.3: a notice the run carried as a code
}

/**
 * Lane D3: the record a harness provider writes when a steered message reached
 * the live turn (`codevalanche.harness_steer_delivered.v1`, see
 * `codevalancheAgentHarnessTelemetry.ts`). Its key order is fixed by the
 * builder, so a prefix says what the line is without parsing it.
 */
export const STEER_DELIVERED_PREFIX = "{\"format\":\"codevalanche.harness_steer_delivered.v1\""
/** The agent gave a steered message back unread at Stop (`steer_withdrawn_envelope` in Rust): it waits in the queue. */
export const STEER_WITHDRAWN_PREFIX = "{\"format\":\"codevalanche.harness_steer_withdrawn.v1\""

/** 1.1.90.3: a run notice is a code; the conversation says it in the person's language. Null for words without a known code. */
export function narrateCodevalancheAgentRunNotice(seq: number, value: unknown): MutableNarration | null {
  const notice = readCodevalancheAgentRunNotice(value)
  return notice && { id: `warning:${seq}`, kind: "warning", text: notice, messageId: null, beforeStepId: null, notice }
}
