import { z } from "zod"
import { Delivered, Refused, CONFLICT, Deferred, Invalid, Live, Rejected, SUCCESS, INVALID } from "../generated/contracts/agent-message/live-control-replies.ts"
import type { AgentScreenData } from "./codevalancheAgentScreen.ts"
import { readControlReceipt } from "./codevalancheControlReceipt.ts"

export type LiveSettingApplied = z.infer<typeof Live | typeof Deferred>["applied"]

// The permission reader has already checked the run identity and duplicate keys.
// Only a native confirmation can change the label for the ongoing turn.
export function liveSettingApplied(answer: unknown): LiveSettingApplied {
  return Live.pick({ ok: true, applied: true }).safeParse(answer).success
    ? Live.shape.applied.value : Deferred.shape.applied.value
}

const absent = z.never().optional()
const confirmed = {
  error: absent, errorCode: absent, code: absent, errorInfo: absent, issues: absent,
  status: absent, statusCode: absent,
}
const live = Live.extend({ ...confirmed, reason: absent })
const deferred = Deferred.extend(confirmed)
const invalid = Invalid.extend({ applied: absent })
const rejected = Rejected.extend({ applied: absent, issues: absent })

// The caller only announces an immediate change after an identified live receipt.
export async function readEffortReceipt(response: Response, runId: string): Promise<AgentScreenData<"runs.effort"> | null> {
  const value = await readControlReceipt(response)
  if (response.ok && response.status === SUCCESS) {
    const data = live.safeParse(value).data ?? deferred.safeParse(value).data
    return data?.runId === runId ? data : null
  }
  if (!response.ok && response.status === INVALID) {
    const data = invalid.safeParse(value).data ?? rejected.safeParse(value).data
    return data?.runId === runId ? data : null
  }
  return null
}

const delivered = Delivered.extend({ ...confirmed, reason: absent })
const refused = Refused.extend({ applied: absent })

// The row still uses a boolean. Neither an HTTP error carrying ok:true nor
// a success status carrying a refusal can close the user's message.
export async function readSubagentReceipt(response: Response) {
  const value = await readControlReceipt(response)
  if (response.ok && response.status === SUCCESS) {
    return delivered.safeParse(value).data ?? null
  }
  if (!response.ok && (response.status === INVALID || response.status === CONFLICT)) {
    return refused.safeParse(value).data ?? null
  }
  return null
}
