import { CODEVALANCHE_CODEX_LIVE_INPUTS_KEY as GLOBAL_LIVE_INPUTS_KEY } from "./codevalancheCliLiveInputObserver.ts"
import type { CodevalancheDesktopNativeAttachment } from "./chat/index.ts"
export { hasCodexCliLiveInput } from "./codevalancheCliLiveInputObserver.ts"

/** A Codex app-server turn that can accept `turn/steer`, keyed by server run id. */
export type CodexCliFollowUpDelivery =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly error: "run_not_live" | "message_empty" | "message_identity_required" | "turn_rejected" | "delivery_indeterminate"
    }

/** `now`: stop the running turn and start the next one with the message (`turn/interrupt`, then `turn/start`). */
export type CodexCliFollowUpMode = "now"

export type CodexCliLiveInput = {
  readonly deliver: (input: {
    readonly message: string
    readonly messageId: string
    /** Server-verified files: `turn/steer` takes the same input items as `turn/start`. */
    readonly attachments?: readonly CodevalancheDesktopNativeAttachment[]
    readonly mode?: CodexCliFollowUpMode
  }) => Promise<CodexCliFollowUpDelivery>
}

type CodexCliLiveInputEntry = {
  readonly live: CodexCliLiveInput
  readonly token: object
}

type CodexCliLiveInputGlobal = typeof globalThis & {
  [GLOBAL_LIVE_INPUTS_KEY]?: Map<string, CodexCliLiveInputEntry>
}

function getCodexCliLiveInputs(): Map<string, CodexCliLiveInputEntry> {
  const root = globalThis as CodexCliLiveInputGlobal
  if (!root[GLOBAL_LIVE_INPUTS_KEY]) root[GLOBAL_LIVE_INPUTS_KEY] = new Map()
  return root[GLOBAL_LIVE_INPUTS_KEY]
}

/** Register one owner and return cleanup that cannot delete a later replacement. */
export function registerCodexCliLiveInput(runId: string, live: CodexCliLiveInput): () => void {
  const token = {}
  const liveInputs = getCodexCliLiveInputs()
  liveInputs.set(runId, { live, token })
  return () => {
    if (liveInputs.get(runId)?.token === token) liveInputs.delete(runId)
  }
}


export async function deliverCodexCliFollowUp(input: {
  readonly runId: string
  readonly message: string
  readonly messageId: string
  readonly attachments?: readonly CodevalancheDesktopNativeAttachment[]
  readonly mode?: CodexCliFollowUpMode
}): Promise<CodexCliFollowUpDelivery> {
  if (!input.message.trim()) return { ok: false, error: "message_empty" }
  const messageId = input.messageId.trim()
  if (!messageId) return { ok: false, error: "message_identity_required" }
  const live = getCodexCliLiveInputs().get(input.runId)?.live
  if (!live) return { ok: false, error: "run_not_live" }
  try {
    return await live.deliver({ message: input.message, messageId, ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.mode ? { mode: input.mode } : {}) })
  } catch {
    return { ok: false, error: "delivery_indeterminate" }
  }
}
