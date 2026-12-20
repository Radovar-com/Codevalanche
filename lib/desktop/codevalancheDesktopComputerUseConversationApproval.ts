import { randomUUID } from "node:crypto"

import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"
import type {
  CodevalancheComputerUseAppApprovalDecision,
  CodevalancheComputerUseAppApprover,
} from "./codevalancheDesktopComputerUseRuntime.ts"
import { waitForCodevalancheDesktopNativeApproval } from "./codevalancheDesktopNativeApprovalBridge.ts"

/** The native method name a Computer Use app question carries in the journal. */
export const CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD = "computer_use.app_access" as const

/** UPF 1.6: the native method of a per-action delete/send/pay confirmation. */
export const CODEVALANCHE_COMPUTER_USE_RISKY_ACTION_METHOD = "computer_use.risky_action" as const

/**
 * CU-2: "Let the agent use {application}?" is asked IN THE CONVERSATION.
 *
 * It used to exist only as a card in the Activity panel, which is usually
 * closed and is fetched only while open, so the first real use looked like
 * "the agent hangs for five minutes, then gives up". The question now travels
 * the same road as every other permission a harness asks for: an
 * `approval.requested` event on the run (so the Studio timeline shows its
 * approval row, and the run reads "waiting for approval"), answered through
 * the same approve route, which resolves the same native approval waiter.
 *
 * The three answers map onto the approval row's grants:
 *   - Allow for this task  -> grant "auto"  -> `allow_once` (this run only; Stop withdraws it)
 *   - Always allow         -> grant "batch" -> `allow_always` (this app, every later task)
 *   - Deny                 -> grant "deny"  -> `deny` (this request only)
 *
 * The wait has no clock, like the harness's own permission prompts: it ends
 * when the person answers or when the run ends (the run's abort signal).
 */
export function createCodevalancheComputerUseConversationApprover(input: {
  runId: string
  harnessId: "claude-code" | "codex"
  emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "approvalRequested">
  signal: AbortSignal
  newId?: () => string
}): CodevalancheComputerUseAppApprover {
  const newId = input.newId ?? randomUUID
  return async (request) => {
    if (request.controlTier === "denied") {
      // The host refuses a blocked app before asking; a question that could
      // never be granted is not put to the person.
      return "deny"
    }
    const approvalId = `native_computer_use_${input.runId}_${newId()}`
    const application = request.appDisplayName.trim().slice(0, 120) || "this application"
    if (request.riskyAction) {
      // UPF 1.6: one delete/send/pay action, asked every time. Whatever the
      // person picks among the allow answers covers THIS action only.
      const verb = { delete: "Delete", send: "Send", pay: "Pay" }[request.riskyAction.category]
      const target = request.riskyAction.target?.trim().slice(0, 80)
      input.emit.approvalRequested({
        approvalId,
        scope: "remote.execute",
        nativeRequest: {
          harnessId: input.harnessId,
          method: CODEVALANCHE_COMPUTER_USE_RISKY_ACTION_METHOD,
          title: target ? `${verb} in ${application}: “${target}”` : `${verb} in ${application}`,
        },
      })
      const actionDecision = await waitForCodevalancheDesktopNativeApproval({
        runId: input.runId,
        approvalId,
        harnessId: input.harnessId,
        method: CODEVALANCHE_COMPUTER_USE_RISKY_ACTION_METHOD,
        scope: "remote.execute",
        signal: input.signal,
      })
      return actionDecision === "deny" ? "deny" : "allow_once"
    }
    input.emit.approvalRequested({
      approvalId,
      scope: "remote.execute",
      nativeRequest: {
        harnessId: input.harnessId,
        method: CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD,
        title: `Use ${application}`,
        computerUse: { application, controlTier: request.controlTier },
      },
    })
    const decision = await waitForCodevalancheDesktopNativeApproval({
      runId: input.runId,
      approvalId,
      harnessId: input.harnessId,
      method: CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD,
      scope: "remote.execute",
      signal: input.signal,
    })
    return mapCodevalancheComputerUseConversationDecision(decision)
  }
}

export function mapCodevalancheComputerUseConversationDecision(
  decision: "allow_once" | "allow_session" | "deny",
): CodevalancheComputerUseAppApprovalDecision {
  if (decision === "deny") return "deny"
  return decision === "allow_session" ? "allow_always" : "allow_once"
}
