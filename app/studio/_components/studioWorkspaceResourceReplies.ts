import { z } from "zod"
import { CodevalancheWorkspaceActivityLedgerReportSchema } from "../../../lib/codevalanche/workspace/schemas/activityLedger.ts"
import { readWorkspacePreviewReply } from "../../../lib/codevalanche/workspace/schemas/preview.ts"
import { fileReply } from "../../../lib/generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { studioPanelsReply } from "../../../lib/generated/contracts/workspace-routes/review-panel-replies.ts"
import { readFields } from "../../../lib/core/keepExtras.ts"
import { readWorkspaceTreeEntries } from "../../../lib/codevalanche/workspace/schemas/workspaceTree.ts"
import { unknownRows } from "../../../lib/core/replyRows.ts"

function fields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value)
}

function accepted(body: unknown): body is Record<string, unknown> {
  return fields(body) && body.ok === true && !("code" in body) && !("error" in body)
    && !("errorCode" in body) && !("errorInfo" in body) && !("status" in body) && !("statusCode" in body)
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function id(value: unknown): value is string {
  return typeof value === "string" && !!value.trim()
}

function identity(url: string) {
  try {
    const { pathname, searchParams } = new URL(url, "http://studio.invalid")
    const match = /\/workspaces\/([^/]+)\/studio-(?:files|panels)\/?$/u.exec(pathname)
    return { workspace: match ? decodeURIComponent(match[1]) : null, path: searchParams.get("path") || null,
      copy: searchParams.get("agentConversationId") || null }
  } catch { return null }
}

function sameWorkspace(value: unknown, workspace: string | null) {
  return value == null || fields(value) && id(value.workspaceId) && (!workspace || value.workspaceId === workspace)
}

function unsupported(value: unknown) {
  if (value === null) return null
  if (fields(value) && count(value.sizeBytes) &&
    (value.kind === "binary" || value.kind === "not_utf8" || value.kind === "too_large")) {
    return { ...value, kind: value.kind, sizeBytes: value.sizeBytes } as const
  }
  return undefined
}

// Missing metadata is supported on earlier hosts. A damaged truncation
// bit still means the tree may be incomplete.
const selection = fileReply.Selected.body.shape.details
const selectionDetails = readFields(selection, {
  intakeReport: z.unknown().optional(), latestReviewCompare: z.unknown().optional(),
  tree: unknownRows,
  treeTruncated: selection.shape.treeTruncated.optional().catch(true),
  latestReviewRunId: selection.shape.latestReviewRunId.optional(),
})

export function readStudioFilesSelection(body: unknown, url: string) {
  const request = identity(url)
  if (!request || !accepted(body)) return null
  const { data: details } = selectionDetails.safeParse(body.details)
  if (!details) return null
  const { selectedPath, selectedFileContent, agentCopy, latestReviewRunId } = details
  if ((selectedPath !== null && !id(selectedPath)) ||
    (request.path !== null && request.path !== selectedPath) ||
    (agentCopy != null && (!id(agentCopy) || agentCopy !== request.copy)) ||
    !sameWorkspace(details.latestReviewCompare, request.workspace) || !sameWorkspace(details.intakeReport, request.workspace)) return null
  const selectedFileUnsupported = unsupported(details.selectedFileUnsupported)
  if (selectedFileUnsupported === undefined || (selectedFileUnsupported && selectedFileContent !== null) ||
    (selectedPath === null && (selectedFileContent !== null || selectedFileUnsupported))) return null
  const { entries: tree, truncated } = readWorkspaceTreeEntries(details.tree, "")
  if (details.tree.length && !tree.length) return null
  return { tree, treeTruncated: truncated || (details.treeTruncated !== undefined && details.treeTruncated !== false),
    selectedPath, selectedFileContent, selectedFileUnsupported, agentCopy: agentCopy ?? null,
    // A review saved without its run still belongs to the project: only the link to the run is missing.
    latestReviewRunId: id(latestReviewRunId) ? latestReviewRunId : null }
}

// The report is derived from the returned rows, including after native truncation.
const reportShape = CodevalancheWorkspaceActivityLedgerReportSchema
const panelReport = reportShape.extend({
  summary: reportShape.shape.summary.loose(),
  entries: reportShape.shape.entries.element.loose().array(),
}).loose()

const unreadCounts = z.object({ summary: z.object({ blockedCount: z.number().int().nonnegative(), warningCount: z.number().int().nonnegative() }) })

function panelAttachments(preview: unknown, activity: unknown, workspace: string | null) {
  // Older panel responses can omit either attachment.
  // A ledger that cannot be read leaves the preview and the saved state beside it.
  const activityLedgerReport = activity == null ? null : panelReport.safeParse(activity).data ?? null
  // One damaged row must not hide how many steps are blocked: the counts stay when they can be read.
  const activityLedgerUnread = activity == null || activityLedgerReport ? null
    : unreadCounts.safeParse(activity).data?.summary ?? { blockedCount: 0, warningCount: 0 }
  if (activityLedgerReport) {
    const { workspaceId, summary, entries } = activityLedgerReport
    if ((workspace && workspaceId !== workspace) || entries.some(row => row.workspaceId !== workspaceId) ||
        summary.entryCount !== entries.length ||
        summary.agentRunCount !== entries.filter(row => row.kind === "agent_run").length ||
        summary.toolCallCount !== entries.filter(row => row.kind === "tool_call").length ||
        summary.workspaceActivityCount !== entries.filter(row => row.kind === "workspace_activity").length ||
        summary.blockedCount !== entries.filter(row => row.status === "blocked").length ||
        summary.warningCount !== entries.filter(row => row.status === "warn").length) return null
  }
  if (preview == null) return { previewSession: null, activityLedgerReport, activityLedgerUnread }
  if (!fields(preview) || !id(preview.workspaceId)) return null
  const expected = workspace ?? activityLedgerReport?.workspaceId ?? preview.workspaceId
  const result = readWorkspacePreviewReply({ ok: true, session: preview }, expected)
  return result.ok ? { previewSession: result.session, activityLedgerReport, activityLedgerUnread } : null
}

// Both attachments have their own readers.
const panelStatus = readFields(studioPanelsReply.shape.panels, {
  previewSession: z.unknown().optional(), activityLedgerReport: z.unknown().optional(),
})

export function readStudioPanelStatus(body: unknown, url: string) {
  const request = identity(url)
  if (!request || !accepted(body)) return null
  const { data: panels } = panelStatus.safeParse(body.panels)
  if (!panels) return null
  const { latestWorkspaceSnapshotId, workspaceDurability: status, previewSession, activityLedgerReport } = panels
  if ((latestWorkspaceSnapshotId !== null && !id(latestWorkspaceSnapshotId)) ||
      !sameWorkspace(previewSession, request.workspace) || !sameWorkspace(activityLedgerReport, request.workspace)) return null
  const attachments = panelAttachments(previewSession, activityLedgerReport, request.workspace)
  if (!attachments) return null
  const { interruptedMutation, journalStatus, runId, fileCount, files } = status
  if (interruptedMutation !== (journalStatus !== "clear")
      || (runId !== null && !id(runId)) || fileCount !== files.length || files.some(file => !id(file.relativePath))
      || (journalStatus === "present" && (!runId || !fileCount))
      || (journalStatus === "clear" && (runId !== null || fileCount !== 0))) return null
  return { ...panels, ...attachments }
}
