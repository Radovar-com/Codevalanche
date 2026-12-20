export type CodevalancheStudioTechnicalApprovalCategory =
  | "workspace_file_edits"
  | "terminal_exec"
  | "browser_preview"
  | "network_access"

export type CodevalancheStudioTechnicalApprovalDecision =
  | { status: "allow"; reason: string }
  | { status: "approval_required"; reason: string }
  | { status: "blocked"; reason: string }

const CODEVALANCHE_STUDIO_PREVIEW_START_APPROVAL_KIND =
  "codevalanche-studio-preview-start-approval:v2" as const

export type CodevalancheStudioPreviewStartApproval = {
  kind: typeof CODEVALANCHE_STUDIO_PREVIEW_START_APPROVAL_KIND
  verified: true
  workspaceId: string
  category: "browser_preview"
  source: "user_approved_once"
}

/**
 * Builds the narrow, single-use presentation proof emitted only after the
 * user accepts the browser-preview boundary. It is deliberately not a saved
 * project rule and carries no universal permission mode.
 */
export function buildCodevalancheStudioPreviewStartApproval(input: {
  workspaceId: string
}): CodevalancheStudioPreviewStartApproval {
  return {
    kind: CODEVALANCHE_STUDIO_PREVIEW_START_APPROVAL_KIND,
    verified: true,
    workspaceId: input.workspaceId,
    category: "browser_preview",
    source: "user_approved_once",
  }
}

export function resolveCodevalancheStudioPreviewStartApproval(input: {
  workspaceId: string
  approval?: unknown
}): CodevalancheStudioTechnicalApprovalDecision {
  return parseCodevalancheStudioPreviewStartApproval(input.approval, input.workspaceId)
    ? {
        status: "allow",
        reason: "Allowed by the one-time browser preview approval for this workspace.",
      }
    : {
        status: "approval_required",
        reason: "Browser preview start requires a one-time approval.",
      }
}

function parseCodevalancheStudioPreviewStartApproval(
  value: unknown,
  workspaceId: string,
): CodevalancheStudioPreviewStartApproval | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    record.kind !== CODEVALANCHE_STUDIO_PREVIEW_START_APPROVAL_KIND ||
    record.verified !== true ||
    record.workspaceId !== workspaceId ||
    record.category !== "browser_preview" ||
    record.source !== "user_approved_once"
  ) return null
  return record as CodevalancheStudioPreviewStartApproval
}
