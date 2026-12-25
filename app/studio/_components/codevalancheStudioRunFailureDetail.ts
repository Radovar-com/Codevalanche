/**
 * Localized failure detail. Missing or unrelated fields keep the caller's normal wording.
 */
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { getCodevalancheLocalizationServerSnapshot, getCodevalancheLocalizationSnapshot } from "../../../lib/localization/codevalancheLocalizationRuntime.ts"
import { modelNoticeCopy } from "../../../lib/localization/codevalancheModelNoticeMessages.ts"
import { codevalancheStudioVisibleText } from "./codevalancheStudioOwnerApprovalsModel.ts"

export function describeCodevalancheStudioRunFailureDetail(
  failedReason: string | null | undefined,
  failedDetail: Readonly<Record<string, string>> | null | undefined,
): string | null {
  const code = failedReason?.trim()
  if (code === "claude_cli_not_signed_in" && failedDetail?.subscriptionStatus === "unconfirmed") {
    return studioT("studio.onboarding.verify.failed.providerDegraded", { provider: "Claude Code" })
  }
  if (code === "claude_cli_executed_model_mismatch" || code === "claude_cli_external_agent_failed") {
    const requested = failedDetail?.requestedModel
    const reported = failedDetail?.reportedModel
    const concrete = /^claude-(?:opus|sonnet|haiku|fable)-[0-9]{1,8}(?:-[0-9]{1,8}){0,2}(?:\[1m\])?$/u
    if (typeof requested !== "string" || typeof reported !== "string" || requested === reported
      || !concrete.test(reported)
      || !(concrete.test(requested) || /^(?:default|best|opus|sonnet|haiku|fable|opusplan)$/u.test(requested))) return null
    const selected = requested === "default" ? studioT("studio.modelPicker.carbon.automatic") : requested
    const snapshot = typeof window === "undefined" ? getCodevalancheLocalizationServerSnapshot() : getCodevalancheLocalizationSnapshot()
    const copy = modelNoticeCopy(snapshot.translator.locale)
    const notice = copy.switched.replace("{requested}", () => selected).replace("{reported}", () => reported)
    const reply = failedDetail?.observedReply
    if (code !== "claude_cli_executed_model_mismatch" || typeof reply !== "string" || !reply.trim()) return notice
    const label = copy.observed.replace("{reported}", () => reported)
    return `${notice}\n\n${label}\n${reply}`
  }
  const server = failedDetail?.server
  if (failedReason?.trim() !== "mcp_server_name_unsupported" || typeof server !== "string" || !server) return null
  return studioT("studio.runFailure.mcpServerNameUnsupported", { server: codevalancheStudioVisibleText(server) })
}
