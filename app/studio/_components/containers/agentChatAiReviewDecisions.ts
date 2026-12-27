// Lot G — G1 (UI-14 part 2): a refusal the server explained is thrown as a
// CodevalancheStudioServerRefusalError (same message as before, plus the server's
// words), so the Studio shows its own sentence followed by that reason.
import { readResponseBody } from "../../../../lib/client-runtime/codevalancheResponseBody.ts"
import {
  acceptsReviewText, HUNK_ID_PATTERN, isReviewRow, readReviewConfirmation, reviewStatus, SHA256_PATTERN,
  type ReviewChoice, type ReviewRow as CodevalancheStudioAiReviewDecisionWire,
} from "../../../../lib/generated/contracts/workspace-routes/review-ledger.ts"
import { reviewWire } from "../../../../lib/generated/contracts/workspace-routes/review-replies.ts"
import { fileReply } from "../../../../lib/generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { selectiveApplyReply } from "../../../../lib/generated/contracts/workspace-routes/review-panel-replies.ts"
import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import {
  codevalancheAiReviewDecisionsRequests,
  codevalancheWorkspaceFileOperationRequests,
  codevalancheWorkspaceFilesRequests,
  codevalancheWorkspaceSelectiveApplyRequests,
} from "../../../../lib/generated/contracts/workspace-routes/index.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioServerRefusalError } from "../codevalancheStudioFailureMessage.ts"
import { STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"

export type CodevalancheStudioAiReviewDecision = ReviewChoice
export type CodevalancheStudioAiReviewDecisionState = Record<string, CodevalancheStudioAiReviewDecision>
export type CodevalancheStudioHunkChoice = {
  hunkId: string
  decision: CodevalancheStudioAiReviewDecision
}

export type CodevalancheStudioAiReviewComment = {
  id: string
  comment: string
  createdAt: string
  revision: number
}

export type CodevalancheStudioAiReviewCommentState = Record<string, CodevalancheStudioAiReviewComment[]>

export type CodevalancheStudioAiReviewCommentSaveResult =
  | { status: "committed"; decision: CodevalancheStudioAiReviewComment }
  | { status: "refused"; message: string }
  | { status: "unconfirmed"; message: string }
  | { status: "busy" }

export type CodevalancheStudioAiReviewCommentEditResult =
  | { status: "committed"; decision: CodevalancheStudioAiReviewComment }
  | { status: "refused" | "unconfirmed"; message: string }
  | { status: "busy" }

export type CodevalancheStudioAiReviewLedgerState = {
  decisions: CodevalancheStudioAiReviewDecisionState
  comments: CodevalancheStudioAiReviewCommentState
  invalidRows?: number[]
}

export type CodevalancheStudioSelectiveApplyCompletion = {
  selfSha256: string
  mutationReceiptSha256: string
  appliedResultSha256: string | null
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

function requestAiReviewDecisions(
  input: { workspaceId: string; fetchImpl?: FetchLike },
  operation: keyof typeof codevalancheAiReviewDecisionsRequests,
  init: Omit<RequestInit, "method">,
): Promise<Response> {
  const { path, method } = codevalancheAiReviewDecisionsRequests[operation](input.workspaceId)
  return (input.fetchImpl || codevalancheRouteFetch)(path, { ...init, method })
}

export function buildAiReviewDecisionKey(
  runId: string,
  filePath: string,
  diffSha256?: string | null,
  operationId?: string | null,
) {
  const identity = diffSha256 || (operationId ? `operation:${operationId.length}:${operationId}` : "legacy")
  return `review:${runId.length}:${runId}:${filePath.length}:${filePath}:${identity}`
}

export function resolveCodevalancheStudioAiReviewFileTarget(input: {
  runId: string
  path: string
  diffSha256?: string | null
  messageId: string
  decisions: CodevalancheStudioAiReviewDecisionState
}): {
  operationId: string | null
  decision: CodevalancheStudioAiReviewDecision | null
} {
  const operationId = input.diffSha256 ? null : input.messageId
  const operationDecision = input.decisions[
    buildAiReviewDecisionKey(input.runId, input.path, input.diffSha256, operationId)
  ]
  if (operationDecision) {
    return { operationId, decision: operationDecision }
  }
  if (!input.diffSha256) {
    return {
      operationId,
      decision: input.decisions[buildAiReviewDecisionKey(input.runId, input.path)] || null,
    }
  }
  return { operationId, decision: null }
}

export function buildAiReviewHunkDecisionKey(
  runId: string,
  filePath: string,
  diffSha256: string,
  hunkId: string,
) {
  return `review-hunk:${runId.length}:${runId}:${filePath.length}:${filePath}:${diffSha256}:${hunkId}`
}

export function collectCodevalancheStudioHunkChoices(input: {
  runId: string
  path: string
  diffSha256: string
  hunkIds: readonly string[]
  decisions: CodevalancheStudioAiReviewDecisionState
}): {
  complete: boolean
  hasRejected: boolean
  choices: CodevalancheStudioHunkChoice[]
} {
  if (
    !input.runId ||
    !input.path ||
    !SHA256_PATTERN.test(input.diffSha256) ||
    input.hunkIds.length === 0 ||
    new Set(input.hunkIds).size !== input.hunkIds.length ||
    input.hunkIds.some((hunkId) => !HUNK_ID_PATTERN.test(hunkId))
  ) {
    return { complete: false, hasRejected: false, choices: [] }
  }
  const choices: CodevalancheStudioHunkChoice[] = []
  for (const hunkId of input.hunkIds) {
    const decision = input.decisions[
      buildAiReviewHunkDecisionKey(input.runId, input.path, input.diffSha256, hunkId)
    ]
    if (decision !== "accepted" && decision !== "rejected") {
      return { complete: false, hasRejected: false, choices: [] }
    }
    choices.push({ hunkId, decision })
  }
  return {
    complete: true,
    hasRejected: choices.some((choice) => choice.decision === "rejected"),
    choices,
  }
}

export async function applyCodevalancheStudioHunkChoices(input: {
  workspaceId: string
  conversationId: string
  runId: string
  snapshotId: string
  path: string
  diffSha256: string
  choices: readonly CodevalancheStudioHunkChoice[]
  fetchImpl?: FetchLike
}): Promise<CodevalancheStudioSelectiveApplyCompletion | null> {
  assertValidHunkApplyInput(input)
  const fetcher = input.fetchImpl ?? codevalancheRouteFetch
  const { path, method } = codevalancheWorkspaceSelectiveApplyRequests.POST(input.workspaceId)
  const proposalResponse = await fetcher(
    path,
    {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: input.conversationId,
        runId: input.runId,
        snapshotId: input.snapshotId,
        path: input.path,
        diffSha256: input.diffSha256,
        choices: input.choices,
      }),
    },
  )
  const proposalPayload = await readJsonObject(proposalResponse)
  if (!proposalResponse.ok || proposalPayload.ok !== true) {
    throw new CodevalancheStudioServerRefusalError(readError(proposalPayload, "Could not materialize hunk choices."), proposalPayload.error)
  }
  const proposal = readExactSelectiveApplyProposal(proposalPayload.proposal)
  if (
    !proposal ||
    proposal.path !== input.path ||
    proposal.diffSha256 !== input.diffSha256
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidHunkProposal, studioT("studio.review.invalid.hunkProposal"))
  }

  if (proposal.action === "none") {
    // Every hunk was kept for a whole-file change: the workspace already holds
    // the selected state and no writer may run.
    return null
  }

  if (proposal.action === "delete") {
    const { path, method } = codevalancheWorkspaceFileOperationRequests.POST(input.workspaceId)
    const deleteResponse = await fetcher(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "delete",
          path: proposal.path,
          expectedContentSha256: proposal.expectedContentSha256,
          selectiveApplyReceipt: proposal.receipt,
        }),
      },
    )
    const deletePayload = await readJsonObject(deleteResponse)
    if (!deleteResponse.ok || deletePayload.ok !== true) {
      throw new CodevalancheStudioServerRefusalError(readError(deletePayload, "Could not apply hunk choices."), deletePayload.error)
    }
    return readSelectiveApplyCompletion(deletePayload)
  }

  const { path: savePath, method: saveMethod } = codevalancheWorkspaceFilesRequests.PUT(input.workspaceId)
  const saveResponse = await fetcher(
    savePath,
    {
      method: saveMethod,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: proposal.path,
        content: proposal.content,
        expectedPreviousContentSha256: proposal.expectedPreviousContentSha256,
        selectiveApplyReceipt: proposal.receipt,
      }),
    },
  )
  const savePayload = await readJsonObject(saveResponse)
  if (!saveResponse.ok || savePayload.ok !== true) {
    throw new CodevalancheStudioServerRefusalError(readError(savePayload, "Could not apply hunk choices."), savePayload.error)
  }
  return readSelectiveApplyCompletion(savePayload)
}

// The completion is display evidence only; Studio never treats it as
// authority. Absent or malformed chains surface as null, not as failure.
function readSelectiveApplyCompletion(
  payload: Record<string, unknown>,
): CodevalancheStudioSelectiveApplyCompletion | null {
  const { data: artifact } = fileReply.Saved.body.shape.selectiveApplyCompletion.safeParse(payload.selectiveApplyCompletion)
  if (!artifact || artifact.kind !== "review.apply_set_materialized" ||
    !SHA256_PATTERN.test(artifact.selfSha256) || !SHA256_PATTERN.test(artifact.mutationReceiptSha256)) return null
  const { selfSha256, mutationReceiptSha256, appliedResultSha256 } = artifact
  return { selfSha256, mutationReceiptSha256, appliedResultSha256 }
}

function projectCodevalancheStudioAiReviewDecisions(
  decisions: readonly CodevalancheStudioAiReviewDecisionWire[],
): CodevalancheStudioAiReviewDecisionState {
  const projected: CodevalancheStudioAiReviewDecisionState = {}
  for (const decision of decisions) {
    // Comments are annotation-only ledger entries: they never illuminate a
    // Keep/Revert control and never complete an apply selection.
    if (decision.kind === "comment") continue
    if (decision.decision !== "accepted" && decision.decision !== "rejected") continue
    const key = decision.scope === "hunk"
      ? buildAiReviewHunkDecisionKey(
          decision.runId,
          decision.path,
          decision.diffSha256!,
          decision.hunkId!,
        )
      : buildAiReviewDecisionKey(
          decision.runId,
          decision.path,
          decision.diffSha256,
          decision.operationId,
        )
    projected[key] = decision.decision
  }
  return projected
}

function projectCodevalancheStudioAiReviewComments(
  entries: readonly CodevalancheStudioAiReviewDecisionWire[],
): CodevalancheStudioAiReviewCommentState {
  // Latest revision wins per thread; tombstoned threads project nothing.
  const latestByThread = new Map<string, CodevalancheStudioAiReviewDecisionWire>()
  for (const entry of entries) {
    if (entry.kind !== "comment") continue
    if (!entry.id) continue
    const threadId = entry.commentId || entry.id
    const revision = typeof entry.revision === "number" && entry.revision > 0 ? entry.revision : 1
    const current = latestByThread.get(threadId)
    const currentRevision = current && typeof current.revision === "number" ? current.revision : 1
    if (!current || revision > currentRevision) {
      latestByThread.set(threadId, { ...entry, revision })
    }
  }
  const projected: CodevalancheStudioAiReviewCommentState = {}
  for (const [threadId, entry] of latestByThread) {
    if (entry.deleted === true || typeof entry.comment !== "string") continue
    const key = buildAiReviewHunkDecisionKey(entry.runId, entry.path, entry.diffSha256!, entry.hunkId!)
    const bucket = projected[key] || (projected[key] = [])
    bucket.push({
      id: threadId,
      comment: entry.comment,
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
      revision: typeof entry.revision === "number" ? entry.revision : 1,
    })
  }
  return projected
}

export async function persistCodevalancheStudioAiReviewCommentEdit(input: {
  workspaceId: string
  commentId: string
  expectedRevision: number
  comment: string
  fetchImpl?: FetchLike
}): Promise<CodevalancheStudioAiReviewComment> {
  if (
    !input.workspaceId || !input.commentId ||
    !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
    !acceptsReviewText("comment", input.comment) || !input.comment.trim()
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentRevision, studioT("studio.review.invalid.commentRevision"))
  }
  const response = await requestAiReviewDecisions(input, "POST", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "comment",
      op: "edit",
      commentId: input.commentId,
      expectedRevision: input.expectedRevision,
      comment: input.comment,
    }),
  })
  const payload = await readJsonObject(response)
  if (!response.ok || payload.ok === false) {
    throw new CodevalancheStudioServerRefusalError(readError(payload, "Could not edit review comment."), payload.error)
  }
  const row = readReviewConfirmation(response, payload, input.workspaceId, reviewStatus.revision)
  if (!row || row.commentId !== input.commentId || row.revision !== input.expectedRevision + 1) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentResponse, studioT("studio.review.invalid.commentResponse"))
  }
  return readConfirmedAiReviewComment(row)
}

export async function persistCodevalancheStudioAiReviewCommentDelete(input: {
  workspaceId: string
  commentId: string
  expectedRevision: number
  fetchImpl?: FetchLike
}): Promise<void> {
  if (
    !input.workspaceId || !input.commentId ||
    !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentRevision, studioT("studio.review.invalid.commentRevision"))
  }
  const response = await requestAiReviewDecisions(input, "POST", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "comment",
      op: "delete",
      commentId: input.commentId,
      expectedRevision: input.expectedRevision,
    }),
  })
  const payload = await readJsonObject(response)
  if (!response.ok || payload.ok !== true) {
    throw new CodevalancheStudioServerRefusalError(readError(payload, "Could not delete review comment."), payload.error)
  }
  const row = readReviewConfirmation(response, payload, input.workspaceId, reviewStatus.revision)
  if (!row || row.kind !== "comment" || row.scope !== "hunk" || row.deleted !== true || row.comment != null ||
      row.commentId !== input.commentId || row.revision !== input.expectedRevision + 1) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentResponse, studioT("studio.review.invalid.commentResponse"))
  }
}

export function mergeCodevalancheStudioAiReviewDecisionState(
  loaded: CodevalancheStudioAiReviewDecisionState,
  local: CodevalancheStudioAiReviewDecisionState,
  startedGeneration = 0,
  currentGeneration = 0,
): CodevalancheStudioAiReviewDecisionState {
  if (startedGeneration !== currentGeneration) return { ...local }
  // A completed no-store load is the durable ledger authority. In particular,
  // absence clears a decision that the server rejected or rolled back.
  return { ...loaded }
}

export function rollbackCodevalancheStudioAiReviewDecision(
  current: CodevalancheStudioAiReviewDecisionState,
  key: string,
  optimistic: CodevalancheStudioAiReviewDecision,
  previous: CodevalancheStudioAiReviewDecision | undefined,
  confirmed?: CodevalancheStudioAiReviewDecision | null,
): CodevalancheStudioAiReviewDecisionState {
  if (current[key] !== optimistic) return current
  const lastConfirmed = confirmed === undefined ? previous : confirmed
  if (lastConfirmed) return { ...current, [key]: lastConfirmed }
  const next = { ...current }
  delete next[key]
  return next
}

export async function loadCodevalancheStudioAiReviewLedger(input: {
  workspaceId: string
  fetchImpl?: FetchLike
}): Promise<CodevalancheStudioAiReviewLedgerState> {
  const response = await requestAiReviewDecisions(input, "GET", { cache: "no-store" })
  const payload = await readJsonObject(response)
  if (!response.ok) throw new CodevalancheStudioServerRefusalError(readError(payload, "Could not load review decisions."), payload.error)
  const page = reviewWire.Ledger.safeParse(payload).data
  if (response.status !== reviewStatus.list || !page || payload.code != null || payload.error != null || payload.errorCode != null ||
      (payload.workspaceId !== undefined && payload.workspaceId !== input.workspaceId)) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidDecisionsResponse, studioT("studio.review.invalid.decisionsResponse"))
  }
  const invalidRows: number[] = []
  const entries: CodevalancheStudioAiReviewDecisionWire[] = []
  page.decisions.forEach((value: unknown, index: number) => {
    if (isReviewRow(value, input.workspaceId)) entries.push(value)
    else invalidRows.push(index)
  })
  if (!entries.length && invalidRows.length) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidDecisionsResponse, studioT("studio.review.invalid.decisionsResponse"))
  }
  return {
    decisions: projectCodevalancheStudioAiReviewDecisions(entries),
    comments: projectCodevalancheStudioAiReviewComments(entries),
    ...(invalidRows.length ? { invalidRows } : {}),
  }
}

export async function persistCodevalancheStudioAiReviewComment(input: {
  workspaceId: string
  runId: string
  path: string
  hunkId: string
  diffSha256: string
  comment: string
  fetchImpl?: FetchLike
}): Promise<CodevalancheStudioAiReviewComment> {
  if (
    !input.workspaceId ||
    !acceptsReviewText("runId", input.runId) ||
    !acceptsReviewText("path", input.path) ||
    !HUNK_ID_PATTERN.test(input.hunkId) ||
    !SHA256_PATTERN.test(input.diffSha256) ||
    !acceptsReviewText("comment", input.comment) || !input.comment.trim()
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidComment, studioT("studio.review.invalid.comment"))
  }
  const response = await requestAiReviewDecisions(input, "POST", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "comment",
      runId: input.runId,
      path: input.path,
      scope: "hunk",
      hunkId: input.hunkId,
      diffSha256: input.diffSha256,
      comment: input.comment,
    }),
  })
  if (response.ok) {
    const payload = await readJsonObject(response)
    const row = readReviewConfirmation(response, payload, input.workspaceId, reviewStatus.create)
    if (!row || row.revision !== 1 || row.id !== row.commentId || row.runId !== input.runId ||
        row.path !== reviewTargetPath(input.path) || row.hunkId !== input.hunkId || row.diffSha256 !== input.diffSha256) {
      throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentResponse, studioT("studio.review.invalid.commentResponse"))
    }
    return readConfirmedAiReviewComment(row)
  }
  const payload = await readJsonObject(response)
  throw new CodevalancheStudioServerRefusalError(readError(payload, "Could not record review comment."), payload.error)
}

function reviewTargetPath(path: string) {
  return path.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "").replaceAll("\\", "/")
}

function readConfirmedAiReviewComment(decision: CodevalancheStudioAiReviewDecisionWire): CodevalancheStudioAiReviewComment {
  if (
    decision.kind !== "comment" || decision.scope !== "hunk" || decision.deleted !== false ||
    !decision.id || !decision.commentId || typeof decision.comment !== "string" ||
    typeof decision.createdAt !== "string" || typeof decision.revision !== "number" || !Number.isSafeInteger(decision.revision)
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidCommentResponse, studioT("studio.review.invalid.commentResponse"))
  }
  return {
    id: decision.commentId,
    comment: decision.comment,
    createdAt: decision.createdAt,
    revision: decision.revision,
  }
}

export async function persistCodevalancheStudioAiReviewDecision(input: {
  workspaceId: string
  runId: string
  path: string
  decision: CodevalancheStudioAiReviewDecision
  scope?: "file" | "hunk" | "operation"
  hunkId?: string | null
  diffSha256?: string | null
  operationId?: string | null
  fetchImpl?: FetchLike
}): Promise<void> {
  assertValidDecision(input)
  const response = await requestAiReviewDecisions(input, "POST", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      runId: input.runId,
      path: input.path,
      decision: input.decision,
      scope: input.scope || "file",
      ...(input.hunkId ? { hunkId: input.hunkId } : {}),
      ...(input.diffSha256 ? { diffSha256: input.diffSha256 } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
    }),
  })
  const payload = await readJsonObject(response)
  if (!response.ok || payload.ok !== true) {
    throw new CodevalancheStudioServerRefusalError(readError(payload, "Could not record review decision."), payload.error)
  }
  const row = readReviewConfirmation(response, payload, input.workspaceId, reviewStatus.create)
  if (!row || row.kind !== "decision" || row.revision !== 1 || row.deleted !== false || row.commentId != null ||
      row.decision !== input.decision || row.runId !== input.runId || row.path !== reviewTargetPath(input.path) ||
      row.scope !== (input.scope || "file") || (row.hunkId ?? null) !== (input.hunkId ?? null) ||
      (row.diffSha256 ?? null) !== (input.diffSha256 ?? null) || (row.operationId ?? null) !== (input.operationId ?? null)) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidDecisionsResponse, studioT("studio.review.invalid.decisionsResponse"))
  }
}

function assertValidDecision(input: CodevalancheStudioAiReviewDecisionWire) {
  const scope = input.scope || "file"
  if (
    !acceptsReviewText("runId", input.runId) ||
    !acceptsReviewText("path", input.path) ||
    (input.decision !== "accepted" && input.decision !== "rejected") ||
    (scope !== "file" && scope !== "hunk" && scope !== "operation") ||
    (input.diffSha256 != null && !SHA256_PATTERN.test(input.diffSha256)) ||
    (input.operationId != null && (typeof input.operationId !== "string" || !input.operationId)) ||
    (scope === "hunk" && (
      !input.diffSha256 ||
      typeof input.hunkId !== "string" ||
      !HUNK_ID_PATTERN.test(input.hunkId) ||
      input.operationId != null
    )) ||
    (scope !== "hunk" && input.hunkId != null)
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidDecision, studioT("studio.review.invalid.decision"))
  }
}

function assertValidHunkApplyInput(input: {
  workspaceId: string
  conversationId: string
  runId: string
  snapshotId: string
  path: string
  diffSha256: string
  choices: readonly CodevalancheStudioHunkChoice[]
}) {
  if (
    !input.workspaceId ||
    !input.conversationId ||
    !input.runId ||
    !input.snapshotId ||
    !input.path ||
    !SHA256_PATTERN.test(input.diffSha256) ||
    !Array.isArray(input.choices) ||
    input.choices.length === 0 ||
    input.choices.length > 64
  ) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidHunkApplyRequest, studioT("studio.review.invalid.hunkApplyRequest"))
  }
  const ids = new Set<string>()
  for (const choice of input.choices) {
    if (
      !choice ||
      !HUNK_ID_PATTERN.test(choice.hunkId) ||
      (choice.decision !== "accepted" && choice.decision !== "rejected") ||
      ids.has(choice.hunkId)
    ) {
      throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.reviewInvalidHunkApplyRequest, studioT("studio.review.invalid.hunkApplyRequest"))
    }
    ids.add(choice.hunkId)
  }
}

function readExactSelectiveApplyProposal(value: unknown) {
  const { data: proposal } = selectiveApplyReply.shape.proposal.safeParse(value)
  if (!proposal || !proposal.path || !SHA256_PATTERN.test(proposal.diffSha256)) return null
  if (proposal.action === "none") return proposal
  const previous = proposal.action === "delete" ? proposal.expectedContentSha256 : proposal.expectedPreviousContentSha256
  if (proposal.action === "create" ? previous !== "absent" : !SHA256_PATTERN.test(previous)) return null
  // Studio treats the receipt as server-owned: it checks only that the receipt
  // exists, is signed, and names the same file and diff generation before
  // forwarding it verbatim. Authoritative verification happens server-side.
  const { signature, path, diffSha256 } = proposal.receipt
  if (typeof signature !== "string" || !SHA256_PATTERN.test(signature) ||
    path !== proposal.path || diffSha256 !== proposal.diffSha256) return null
  return proposal
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  const payload: unknown = await readResponseBody(response)
  return isJsonObject(payload) ? payload : {}
}

function readError(payload: Record<string, unknown>, fallback: string) {
  return typeof payload.error === "string" && payload.error.trim() ? payload.error : fallback
}
