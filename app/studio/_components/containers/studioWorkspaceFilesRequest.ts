import type { CodevalancheStudioShellProps, CodevalancheStudioResolvedWorkspaceFiles, CodevalancheStudioResolvedWorkspacePanels } from "../codevalancheStudioShellProps"
import { StudioReadFailure } from "../boot/codevalancheStudioReadRecovery.ts"

const STUDIO_FILES_FAILURE_KEY = "studio.files.loadProjectFilesFailed"
/** The files are there; the saved changes of the last run beside them cannot be read. */
export const STUDIO_REVIEW_FAILURE_KEY = "studio.runCard.changes.inspectUnavailable"
const SNAPSHOT_ID_FAILURE_KEY = "studio.snapshot.invalidId"
const SNAPSHOT_RECORD_FAILURE_KEY = "studio.snapshot.invalidRecord"

export function studioWorkspaceFilesFailureKey(error: unknown) {
  if (error instanceof StudioReadFailure) {
    if (error.code === "snapshot_id_invalid") return SNAPSHOT_ID_FAILURE_KEY
    if (error.code === "snapshot_record_invalid") return SNAPSHOT_RECORD_FAILURE_KEY
  }
  return STUDIO_FILES_FAILURE_KEY
}

export function isStudioWorkspaceFilesFailureKey(key: string) {
  return key === STUDIO_FILES_FAILURE_KEY || key === STUDIO_REVIEW_FAILURE_KEY || key === SNAPSHOT_ID_FAILURE_KEY || key === SNAPSHOT_RECORD_FAILURE_KEY
}

/**
 * What makes a file-tree read a DIFFERENT question (Lot 3, step 4).
 *
 * The shell used to fire the studio-files fetch from an effect that depended on
 * the `selected` OBJECT. Every server payload is a new object, so every
 * `router.refresh()` — including the one a conversation switch asks for behind
 * the swap — re-read a tree that had not changed: measured at ~145 ms p50 on
 * the reference profile, paid on each switch, for bytes identical to the ones
 * already on screen.
 *
 * The read is keyed instead by what the answer actually depends on: the
 * workspace, the URL that carries the requested path, whether a path was asked
 * for at all, and an explicit tree revision. A→B inside one project changes
 * none of those, so no second read is issued. Anything that really changes the
 * tree — a save, a rename, a delete, a snapshot restore, a git operation —
 * bumps the revision, which is a different identity and therefore a new read.
 *
 * Kept pure (no React, no browser globals) so the contract is tested in the
 * node harness; the shell supplies the payload, the revision and the state.
 */
export type StudioWorkspaceFilesRequest = {
  url: string
  identity: string
}

type StudioSelectedPayload = CodevalancheStudioShellProps["selected"]

export function buildStudioWorkspacePanelsRequest(payload: StudioSelectedPayload, revision?: number, scope?: string) {
  if (!payload?.panelsRequestUrl) return null
  const resourceKey = scope === undefined ? `${payload.workspace.id}|${payload.panelsRequestUrl}`
    : JSON.stringify([scope, payload.workspace.id, payload.panelsRequestUrl])
  return { url: payload.panelsRequestUrl, resourceKey, identity: revision === undefined ? resourceKey : `${resourceKey}|${revision}` }
}

export function buildStudioWorkspaceFilesRequest(
  payload: StudioSelectedPayload,
  filesRevision: number,
  /** SOL-24n 0010: the open conversation, whose agent copy the tree shows when it has one. */
  agentCopyConversation?: string | null,
): StudioWorkspaceFilesRequest | null {
  if (!payload?.filesRequestUrl) return null
  const url = agentCopyConversation
    ? `${payload.filesRequestUrl}${payload.filesRequestUrl.includes("?") ? "&" : "?"}agentConversationId=${encodeURIComponent(agentCopyConversation)}`
    : payload.filesRequestUrl
  return {
    url,
    // The conversation is absent unless it has its own agent copy: a project's
    // files do not change because a different thread of it is on screen.
    identity: [
      payload.workspace.id,
      url,
      payload.selectedPathRequested ? "path" : "no-path",
      String(filesRevision),
    ].join("|"),
  }
}

/**
 * True when this read has neither been answered nor already been asked.
 *
 * `resolvedIdentity` is the identity of the details currently held;
 * `inFlightIdentity` is the identity of the request that has not answered yet.
 * A failed read settles with its own identity, so a broken tree is reported
 * once instead of being retried on every render.
 */
export function shouldFetchStudioWorkspaceFiles(input: {
  request: StudioWorkspaceFilesRequest | null
  resolvedIdentity: string | null
  inFlightIdentity: string | null
}): boolean {
  if (!input.request) return false
  if (input.request.identity === input.resolvedIdentity) return false
  if (input.request.identity === input.inFlightIdentity) return false
  return true
}

/** The tree a read answers with: its project and its agent copy, whichever file was asked for beside it. */
function filesTreeUrl(requestUrl: string) {
  const [route, query = ""] = requestUrl.split("?")
  const params = new URLSearchParams(query)
  params.delete("path")
  return `${route}?${params}`
}

export function projectStudioWorkspaceFilesSelection({
  initialSelected, resolvedFiles, filesRequest, resolvedPanels, panelsRequest,
}: {
  initialSelected: StudioSelectedPayload
  resolvedFiles: CodevalancheStudioResolvedWorkspaceFiles
  filesRequest: StudioWorkspaceFilesRequest | null
  resolvedPanels: CodevalancheStudioResolvedWorkspacePanels
  panelsRequest: { url: string; identity: string; resourceKey?: string } | null
}) {
  if (!initialSelected) return initialSelected
  // A refresh replaces the server payload before its lazy reads settle. Keep
  // the same requested file selected during that gap, or the editor treats
  // the temporary null path as a deselection and drops its live buffer. The
  // details belong to this payload when they answer the SAME question, which
  // is exactly what the request identity says.
  const samePanelsResource = resolvedPanels?.identity === panelsRequest?.identity
    || Boolean(resolvedPanels?.resourceKey && resolvedPanels.resourceKey === panelsRequest?.resourceKey)
  const panels = samePanelsResource ? resolvedPanels?.panels : null
  if (!resolvedFiles?.details && !panels) return initialSelected
  // Opening another file asks for the same tree again beside that file. The
  // list already read stays on screen meanwhile; the file itself does not.
  const heldTree = resolvedFiles?.details && filesRequest
    && filesTreeUrl(resolvedFiles.requestUrl) === filesTreeUrl(filesRequest.url)
    ? { tree: resolvedFiles.details.tree, treeTruncated: resolvedFiles.details.treeTruncated } : {}
  return {
    ...initialSelected,
    ...heldTree,
    // Compared by request URL, not by identity: a revision bump re-reads the
    // same question, and dropping the known answer while that read is in
    // flight would show the editor a null path and cost it its live buffer.
    ...(resolvedFiles?.details && resolvedFiles.requestUrl === filesRequest?.url ? resolvedFiles.details : {}),
    ...(panels ?? {}),
  }
}
