import { translateCodevalancheStudio as studioT } from "../localization/codevalancheStudioLocalization.ts"
import type { CodevalancheComposerAutoContinueRefusalCode } from "./codevalancheComposerFollowUpContract.ts"

/** Why a mid-run message is queued instead of steered, in the reader's words. */
export function describeCodevalancheFollowUpUnsupported(harnessLabel: string | null | undefined): string {
  const harness = harnessLabel?.trim()
  return harness ? studioT("studio.followUp.steerUnsupportedNamed", { harness }) : studioT("studio.followUp.steerUnsupported")
}

/** Why a pending question is not continued automatically, chosen by the refusal code. */
export function describeCodevalancheAutoContinueRefusal(code: CodevalancheComposerAutoContinueRefusalCode): string {
  switch (code) {
    case "disabled": return studioT("studio.autoContinue.reason.off")
    case "user_responding": return studioT("studio.autoContinue.reason.userResponding")
    case "no_safe_resume": return studioT("studio.autoContinue.reason.noSafeResume")
    case "approval": return studioT("studio.autoContinue.reason.approval")
    case "permission_request": return studioT("studio.autoContinue.reason.permissionRequest")
    case "destructive_action": return studioT("studio.autoContinue.reason.destructiveAction")
    case "authentication": return studioT("studio.autoContinue.reason.authentication")
    case "credentials": return studioT("studio.autoContinue.reason.credentials")
    case "purchase": return studioT("studio.autoContinue.reason.purchase")
    case "external_communication": return studioT("studio.autoContinue.reason.externalCommunication")
    case "no_resume_handle": return studioT("studio.autoContinue.reason.noResumeHandle")
    default: return studioT("studio.autoContinue.reason.notMinor")
  }
}
