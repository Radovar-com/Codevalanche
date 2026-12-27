import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { codevalancheStudioIgnoredFilesNotice } from "./codevalancheStudioActivityGitModel.ts"

const PR_ERROR_KEYS = {
  list: "studio.git.prError.list", detail: "studio.git.prError.detail", create: "studio.git.prError.create", generate: "studio.git.prTemplate.generationFailed",
  review: "studio.git.prError.review", watch: "studio.git.prError.watch", conversation: "studio.git.prError.conversation",
  warning: "studio.git.prError.warning", rollback: "studio.git.prError.restorePartial",
} as const

/** Only closed codes and owned copy reach this panel. */
export function describeCodevalancheStudioPrError(operation: keyof typeof PR_ERROR_KEYS, cause?: unknown, status?: number): string {
  const record = cause && typeof cause === "object" ? cause as { code?: unknown; error?: unknown; message?: unknown; httpStatus?: unknown; files?: readonly string[] } : {}
  const code = typeof record.code === "string" ? record.code
    : typeof cause === "string" ? cause : typeof record.error === "string" ? record.error : typeof record.message === "string" ? record.message : ""
  switch (code) {
    case "provider_unauthenticated":
      return `${studioT("studio.git.pr.action.signInGh")} ${studioT("studio.git.pr.summary.signedOut")} (CV-PR-101)`
    case "provider_unavailable": return studioT("studio.git.prError.providerUnavailable")
    case "repository_not_on_forge":
      return `${studioT("studio.git.pr.action.addGithubRemote")} ${studioT("studio.git.pr.summary.noRemote")} (CV-PR-102)`
    case "git_not_installed":
      return `${studioT("studio.git.notInstalledNextStep")} ${studioT("studio.git.notInstalled")} (CV-PR-103)`
    case "repository_not_initialized":
      return `${studioT("studio.git.initializeGit")}. ${studioT("studio.git.notARepositoryYet")} (CV-PR-104)`
    case "inside_another_repository":
      return `${studioT("studio.git.openContainingRepository")} ${studioT("studio.git.insideAnotherRepository")} (CV-PR-107)`
    case "watch_disabled": return `${studioT("studio.git.watchDisabledHint")} (CV-PR-105)`
    case "watch_fix_changed": return studioT("studio.git.watchConversationOpenFailed")
    case "watch_stop_not_saved": return studioT("studio.git.prError.stopNotSaved")
    case "watch_not_found":
    case "pull_request_not_found": return studioT("studio.git.prError.missing")
    case "pull_request_template_unreadable": return studioT("studio.git.prTemplate.unreadable")
    // The branch to describe is missing; without a model, or with an empty answer, the typed text stays.
    case "head_unready": return studioT("studio.git.pr.checkoutBranch")
    case "model_not_configured":
    case "model_empty_answer": return studioT("studio.git.prTemplate.generationFailed")
    case "ignored_files_in_the_way": return codevalancheStudioIgnoredFilesNotice(record.files) ?? studioT(PR_ERROR_KEYS[operation])
    case "status_stale":
    case "remote_conflict":
    case "repository_mismatch": return studioT("studio.git.prError.reviewChanged")
  }
  if (code === studioT("studio.git.pr.reviewStagedFirst") || code === studioT("studio.git.pr.chooseWorkspace")) return `${code} (CV-PR-015)`
  if (status === 401 || record.httpStatus === 401) return `${studioT("studio.account.restoreFailedAction")}. ${studioT("studio.account.error.sessionExpired")} (CV-PR-106)`
  if (operation === "warning" && code.split(":", 1)[0] === "github_credential_disposal_failed") return studioT("studio.git.prError.cleanup")
  return studioT(PR_ERROR_KEYS[operation])
}

export function createCodevalancheStudioPrError(operation: keyof typeof PR_ERROR_KEYS, payload: unknown, status?: number): Error & { code?: string; httpStatus?: number } {
  const code = payload && typeof payload === "object" && "code" in payload && typeof payload.code === "string" ? payload.code : undefined
  const files = payload && typeof payload === "object" && "files" in payload ? payload.files : undefined
  return Object.assign(new Error(describeCodevalancheStudioPrError(operation, payload, status)), { code, files, httpStatus: status })
}
