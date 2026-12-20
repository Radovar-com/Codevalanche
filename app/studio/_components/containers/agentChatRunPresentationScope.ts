import type { StudioRunContextIdentity } from "./studioRunContextGuard.ts"

export type AgentChatRunPresentationScope<TToast, TError = string> = {
  setError: (message: TError | null) => void
  setToast: (toast: TToast) => void
}

/**
 * Global feedback belongs to the conversation visible at presentation time.
 * Run-owned state may continue to update in the background, but it must not
 * overwrite the error banner or toast of a newly rendered conversation.
 */
export function createAgentChatRunPresentationScope<TToast, TError = string>(input: {
  runContext: StudioRunContextIdentity
  isRunContextRendered: (runContext: StudioRunContextIdentity) => boolean
  setError: (message: TError | null) => void
  setToast: (toast: TToast) => void
}): AgentChatRunPresentationScope<TToast, TError> {
  return {
    setError(message) {
      if (input.isRunContextRendered(input.runContext)) input.setError(message)
    },
    setToast(toast) {
      if (input.isRunContextRendered(input.runContext)) input.setToast(toast)
    },
  }
}
