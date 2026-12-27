import { ArtifactFailure, ArtifactOpened } from "../../../lib/generated/contracts/workspace-routes/artifact-replies.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

// The error field is a legacy diagnostic, sometimes intended for an agent.
// Only an explicit (code, pageIssue) pair can select localized copy.
function issueKey(code: unknown, issue: unknown): Extract<CodevalancheStudioLocaleKey, `studio.artifacts.${string}`> | undefined {
  switch (code) {
    case "artifact_missing": return "studio.artifacts.fileGone"
    case "artifact_open_failed": return "studio.artifacts.openFailed"
    case "projects_clock": return "studio.artifacts.clockUnavailable"
    case "page_draft_conflict": return "studio.artifacts.draftConflict"
    case "page_not_found": return "studio.artifacts.pageMissing"
    case "page_kind_unsupported": return "studio.artifacts.pageNewerApp"
    case "page_version_conflict": return "studio.artifacts.conflict"
    case "page_data_invalid": return "studio.artifacts.pageUnverified"
    case "board_version_conflict": return "studio.artifacts.boardConflict"
    case "page_draft_active": return "studio.artifacts.boardFrameDraft"
    case "invalid_publication":
      switch (issue) {
        case "board_fields": return "studio.artifacts.boardFieldsIssue"
        case "board_too_large": return "studio.artifacts.boardTooLarge"
        case "board_frame": return "studio.artifacts.boardFrameIssue"
        case "board_page": return "studio.artifacts.boardPageIssue"
        case "board_batch": return "studio.artifacts.boardBatchLimit"
        case "project_board_limit": return "studio.artifacts.projectBoardLimit"
        case "page_export_too_large": return "studio.artifacts.pageExportTooLarge"
        case "page_limit": return "studio.artifacts.pageLimit"
        case "page_html": return "studio.artifacts.pageHtml"
        case "page_too_large": return "studio.artifacts.pageTooLarge"
        case "page_empty": return "studio.artifacts.pageEmpty"
        case "page_check_mismatch": return "studio.artifacts.pageUnverified"
        case "page_version_gone": return "studio.artifacts.pageVersionGone"
        case "comment_request": return "studio.artifacts.commentError"
        case "comment_anchor": return "studio.artifacts.commentAnchor"
        case "comment_text": return "studio.artifacts.commentTextLimit"
        case "comment_thread_limit": return "studio.artifacts.threadLimit"
        case "comment_reply_limit": return "studio.artifacts.replyLimit"
      }
  }
}

class PageFailure extends CodevalancheStudioError {
  readonly key: Extract<CodevalancheStudioLocaleKey, `studio.artifacts.${string}`>
  constructor(code: string, key: Extract<CodevalancheStudioLocaleKey, `studio.artifacts.${string}`>) {
    super(code, key)
    this.key = key
  }
}

export function pageFailureKey(cause: unknown, fallback: Extract<CodevalancheStudioLocaleKey, `studio.artifacts.${string}`>) {
  return cause instanceof PageFailure ? cause.key : fallback
}

function envelope(body: unknown): body is Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body)
}

const success = ArtifactOpened.loose()
const failure = ArtifactFailure.loose().partial({ ok: true })

/** Decode the body once. Malformed responses keep each operation's existing fallback. */
export async function pageResult(response: Pick<Response, "ok" | "json" | "status">, action?: "editPageVersion") {
  const body: unknown = await response.json()
  if (envelope(body)) {
    if (response.ok && success.safeParse(body).success && (action !== "editPageVersion" || response.status === 200)) return body
    // Only legacy version writes returned a bare 409. Never reinterpret another action or a diagnostic.
    const legacyConflict = action === "editPageVersion" && response.status === 409
      && body.ok === false && Object.keys(body).length === 1
    const code = legacyConflict ? "page_version_conflict" : failure.safeParse(body).data?.code
    const key = issueKey(code, body.pageIssue)
    if (key && typeof code === "string") throw new PageFailure(code, key)
  }
  throw new Error()
}
