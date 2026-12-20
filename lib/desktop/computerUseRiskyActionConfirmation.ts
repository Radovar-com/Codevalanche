import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
  type CodevalancheComputerUseControlTier,
  type CodevalancheComputerUseObservation,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
  type CodevalancheComputerUseSession,
} from "./codevalancheDesktopComputerUseProtocol.ts"
import {
  classifyComputerUseRiskyActRequest,
  type ComputerUseRiskyActionCategory,
} from "./computerUseRiskyActionClassifier.ts"

type Decision = "allow_once" | "allow_always" | "deny"

/** The run's conversation approver, as the runtime holds it. */
export type ComputerUseRiskyActionAsker = (request: Readonly<{
  appDisplayName: string
  controlTier: CodevalancheComputerUseControlTier
  riskyAction?: Readonly<{ category: ComputerUseRiskyActionCategory; target: string | null }>
}>) => Promise<Decision>

/**
 * UPF 1.6: a delete, send or pay action is put to the person in the run's
 * conversation EVERY time — an "Always allow" on the app does not cover it,
 * and no answer to this question is remembered. With no conversation to ask
 * in, the action is refused. Null: not such an action. "confirmed": the person
 * said yes to this one action.
 *
 * The runtime calls it before the native host is asked, with the session and
 * the latest observation that belong to the addressed session only.
 */
export async function confirmComputerUseRiskyAction(input: {
  envelope: CodevalancheComputerUseRequestEnvelope
  session: CodevalancheComputerUseSession | null
  observation: CodevalancheComputerUseObservation | null
  appDisplayName: string | null
  approver: ComputerUseRiskyActionAsker | undefined
  signal?: AbortSignal
  log: (event: string, fields: Record<string, string | number | boolean | null>) => void
}): Promise<CodevalancheComputerUseResponseEnvelope | "confirmed" | null> {
  const { envelope, session, observation, approver, signal } = input
  const verdict = classifyComputerUseRiskyActRequest(envelope.request, {
    accessibilityTree: observation?.accessibility?.tree ?? null,
    focusedElement: observation?.accessibility?.focusedElement ?? null,
    appDisplayName: input.appDisplayName,
    windowTitle: session?.target.title ?? null,
  })
  if (!verdict) return null
  // Category and rule only: never typed text, keys, coordinates or titles.
  input.log("computer_use.action_confirmation_requested", {
    runId: envelope.runId,
    category: verdict.category,
    rule: verdict.rule,
    where: approver ? "conversation" : "none",
  })
  const refuse = (code: "action_confirmation_required" | "interrupted", message: string): CodevalancheComputerUseResponseEnvelope => ({
    protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
    requestId: envelope.requestId,
    response: { type: "error", error: { code, message, retryable: false } },
  })
  if (!approver) {
    return refuse("action_confirmation_required",
      `This ${verdict.category} action needs the person's confirmation in the conversation, and this task has none. Nothing was clicked or typed.`)
  }
  let decision: Decision
  try {
    decision = await new Promise<Decision>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("computer_use_confirmation_cancelled"))
        return
      }
      const onAbort = () => reject(new Error("computer_use_confirmation_cancelled"))
      signal?.addEventListener("abort", onAbort, { once: true })
      approver({
        appDisplayName: input.appDisplayName ?? "this application",
        controlTier: session?.target.controlTier ?? "full",
        riskyAction: { category: verdict.category, target: verdict.target },
      }).then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort))
    })
  } catch {
    return refuse("interrupted", "The confirmation ended before the person answered. Nothing was clicked or typed.")
  }
  input.log("computer_use.action_confirmation_decided", {
    runId: envelope.runId,
    category: verdict.category,
    allowed: decision !== "deny",
  })
  if (decision === "deny") {
    return refuse("action_confirmation_required", `The user declined this ${verdict.category} action. Nothing was clicked or typed.`)
  }
  return "confirmed"
}
