import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"

import { recordWorkspaceActivity } from "./workspaceActivity.ts"
import type { CodevalancheWorkspaceMutationReceipt } from "./workspaceMutationReceipt.ts"

const RECEIPT_VERSION = 1
const RECEIPT_TTL_MS = 10 * 60 * 1000
// Consumed signatures must outlive the receipt TTL so a replay can never win
// by waiting for eviction: entries are purged only after every receipt they
// could match is already refused as expired.
const CONSUMED_RETENTION_MS = RECEIPT_TTL_MS + 60_000
const MAX_CONSUMED_RECEIPTS = 4096
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const HUNK_ID_PATTERN = /^hunk_[a-f0-9]{32}$/

export type CodevalancheWorkspaceSelectiveApplyAction = "write" | "create" | "delete"

export type CodevalancheWorkspaceSelectiveApplyReceipt = {
  version: 1
  workspaceId: string
  conversationId: string
  runId: string
  path: string
  snapshotId: string
  action: CodevalancheWorkspaceSelectiveApplyAction
  diffSha256: string
  beforeSha256: string | null
  afterSha256: string | null
  hunkIds: string[]
  choices: Array<{ hunkId: string; decision: "accepted" | "rejected" }>
  proposalContentSha256: string | null
  expectedPreviousContentSha256: string
  issuedAt: string
  signature: string
}

// The terminal chain artifact: one selective-apply receipt joined to the O9
// mutation receipt that actually landed it, published through the O0 activity
// owner. It is evidence, never authority; verification is a pure self-hash.
export type CodevalancheWorkspaceSelectiveApplyCompletion = {
  version: 1
  kind: "review.apply_set_materialized"
  workspaceId: string
  conversationId: string
  runId: string
  path: string
  snapshotId: string
  action: CodevalancheWorkspaceSelectiveApplyAction
  diffSha256: string
  beforeSha256: string | null
  afterSha256: string | null
  hunkIds: string[]
  choices: Array<{ hunkId: string; decision: "accepted" | "rejected" }>
  proposalContentSha256: string | null
  expectedPreviousContentSha256: string
  receiptSignature: string
  mutationReceiptSha256: string
  mutationVerified: true
  appliedResultSha256: string | null
  appliedAt: string
  selfSha256: string
}

type CodevalancheWorkspaceSelectiveApplyCompletionRefusal =
  | "mutation_missing"
  | "mutation_unverified"
  | "path_not_in_mutation"
  | "mutation_mismatch"

export type CodevalancheWorkspaceSelectiveApplyCompletionVerdict =
  | { ok: true; artifact: CodevalancheWorkspaceSelectiveApplyCompletion }
  | { ok: false; reason: CodevalancheWorkspaceSelectiveApplyCompletionRefusal }

type CodevalancheWorkspaceSelectiveApplyReceiptRefusal =
  | "invalid_shape"
  | "forged"
  | "expired"
  | "consumed"
  | "saturated"
  | "workspace_mismatch"
  | "path_mismatch"
  | "action_mismatch"
  | "content_mismatch"
  | "preimage_mismatch"

export type CodevalancheWorkspaceSelectiveApplyReceiptVerdict =
  | { ok: true; receipt: CodevalancheWorkspaceSelectiveApplyReceipt }
  | { ok: false; reason: CodevalancheWorkspaceSelectiveApplyReceiptRefusal }

type ReceiptAuthorityState = {
  key: Buffer
  consumed: Map<string, string>
}

// The signing key is process-local on purpose: a receipt must come from this
// server's own proposal computation, and a restart fails closed by refusing
// every previously issued receipt. globalThis survives dev-server HMR module
// re-evaluation without becoming a durable second store.
function getReceiptAuthorityState(): ReceiptAuthorityState {
  const globalScope = globalThis as typeof globalThis & {
    __codevalancheSelectiveApplyReceiptState?: ReceiptAuthorityState
  }
  if (!globalScope.__codevalancheSelectiveApplyReceiptState) {
    globalScope.__codevalancheSelectiveApplyReceiptState = {
      key: randomBytes(32),
      consumed: new Map(),
    }
  }
  return globalScope.__codevalancheSelectiveApplyReceiptState
}

export function issueWorkspaceSelectiveApplyReceipt(input: {
  workspaceId: string
  conversationId: string
  runId: string
  path: string
  snapshotId: string
  action: CodevalancheWorkspaceSelectiveApplyAction
  diffSha256: string
  beforeSha256: string | null
  afterSha256: string | null
  hunkIds: readonly string[]
  choices: ReadonlyArray<{ hunkId: string; decision: "accepted" | "rejected" }>
  proposalContentSha256: string | null
  expectedPreviousContentSha256: string
  issuedAt?: string
}): CodevalancheWorkspaceSelectiveApplyReceipt {
  const body = {
    version: RECEIPT_VERSION as 1,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    runId: input.runId,
    path: input.path,
    snapshotId: input.snapshotId,
    action: input.action,
    diffSha256: input.diffSha256,
    beforeSha256: input.beforeSha256,
    afterSha256: input.afterSha256,
    hunkIds: [...input.hunkIds],
    choices: input.choices.map((choice) => ({ hunkId: choice.hunkId, decision: choice.decision })),
    proposalContentSha256: input.proposalContentSha256,
    expectedPreviousContentSha256: input.expectedPreviousContentSha256,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  }
  if (!isValidReceiptBody(body)) {
    throw new Error("Invalid selective-apply receipt body.")
  }
  return {
    ...body,
    signature: signReceiptBody(body),
  }
}

export function verifyAndConsumeWorkspaceSelectiveApplyReceipt(input: {
  receipt: unknown
  expect: {
    workspaceId: string
    path: string
    action: CodevalancheWorkspaceSelectiveApplyAction
    contentSha256: string | null
    expectedPreviousContentSha256: string
  }
  now?: number
}): CodevalancheWorkspaceSelectiveApplyReceiptVerdict {
  const receipt = readReceiptShape(input.receipt)
  if (!receipt) {
    return { ok: false, reason: "invalid_shape" }
  }

  const { signature, ...body } = receipt
  const expectedSignature = signReceiptBody(body)
  if (!timingSafeHexEqual(signature, expectedSignature)) {
    return { ok: false, reason: "forged" }
  }

  const issuedAtMs = Date.parse(receipt.issuedAt)
  const nowMs = input.now ?? Date.now()
  if (!Number.isFinite(issuedAtMs) || nowMs - issuedAtMs > RECEIPT_TTL_MS || issuedAtMs - nowMs > 60_000) {
    return { ok: false, reason: "expired" }
  }

  if (receipt.workspaceId !== input.expect.workspaceId) {
    return { ok: false, reason: "workspace_mismatch" }
  }
  if (receipt.path !== input.expect.path) {
    return { ok: false, reason: "path_mismatch" }
  }
  if (receipt.action !== input.expect.action) {
    return { ok: false, reason: "action_mismatch" }
  }
  if (receipt.proposalContentSha256 !== input.expect.contentSha256) {
    return { ok: false, reason: "content_mismatch" }
  }
  if (receipt.expectedPreviousContentSha256 !== input.expect.expectedPreviousContentSha256) {
    return { ok: false, reason: "preimage_mismatch" }
  }

  const state = getReceiptAuthorityState()
  if (state.consumed.has(signature)) {
    return { ok: false, reason: "consumed" }
  }
  for (const [consumedSignature, consumedAt] of state.consumed) {
    if (nowMs - Date.parse(consumedAt) > CONSUMED_RETENTION_MS) {
      state.consumed.delete(consumedSignature)
    } else {
      break
    }
  }
  if (state.consumed.size >= MAX_CONSUMED_RECEIPTS) {
    // Never evict a live consumption record to make room: refusing new
    // verifications is fail-closed, silently re-admitting replays is not.
    return { ok: false, reason: "saturated" }
  }
  state.consumed.set(signature, new Date(nowMs).toISOString())

  return { ok: true, receipt }
}

export async function recordWorkspaceSelectiveApplyLinkage(input: {
  workspaceId: string
  workspaceRoot: string
  receipt: CodevalancheWorkspaceSelectiveApplyReceipt
}) {
  await recordWorkspaceActivity({
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    source: "file_operation",
    actor: "user",
    summary: `Selective hunk apply consumed receipt for ${input.receipt.path} (run ${input.receipt.runId}, diff ${input.receipt.diffSha256.slice(0, 12)}).`,
    fileChanges: [],
    turnId: input.receipt.runId,
    metadata: { selectiveApplyReceipt: input.receipt },
  })
}

// Joins the consumed selective-apply receipt with the O9 mutation receipt the
// door returned. Pure: no clock, no filesystem; refusal means the chain must
// NOT publish a success artifact.
export function buildWorkspaceSelectiveApplyCompletion(input: {
  receipt: CodevalancheWorkspaceSelectiveApplyReceipt
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null | undefined
  appliedAt?: string
}): CodevalancheWorkspaceSelectiveApplyCompletionVerdict {
  const mutationReceipt = input.mutationReceipt
  if (!mutationReceipt) {
    return { ok: false, reason: "mutation_missing" }
  }
  if (mutationReceipt.verified !== true) {
    return { ok: false, reason: "mutation_unverified" }
  }
  const entry = mutationReceipt.files.find((file) => file.relativePath === input.receipt.path)
  if (!entry) {
    return { ok: false, reason: "path_not_in_mutation" }
  }
  if (input.receipt.action === "delete") {
    if (entry.action !== "delete" || entry.actualContentSha256 !== null) {
      return { ok: false, reason: "mutation_mismatch" }
    }
  } else {
    if (
      entry.action !== "write" ||
      entry.actualContentSha256 === null ||
      entry.actualContentSha256 !== input.receipt.proposalContentSha256
    ) {
      return { ok: false, reason: "mutation_mismatch" }
    }
  }

  const body: Omit<CodevalancheWorkspaceSelectiveApplyCompletion, "selfSha256"> = {
    version: 1,
    kind: "review.apply_set_materialized",
    workspaceId: input.receipt.workspaceId,
    conversationId: input.receipt.conversationId,
    runId: input.receipt.runId,
    path: input.receipt.path,
    snapshotId: input.receipt.snapshotId,
    action: input.receipt.action,
    diffSha256: input.receipt.diffSha256,
    beforeSha256: input.receipt.beforeSha256,
    afterSha256: input.receipt.afterSha256,
    hunkIds: [...input.receipt.hunkIds],
    choices: input.receipt.choices.map((choice) => ({ ...choice })),
    proposalContentSha256: input.receipt.proposalContentSha256,
    expectedPreviousContentSha256: input.receipt.expectedPreviousContentSha256,
    receiptSignature: input.receipt.signature,
    mutationReceiptSha256: hashCanonicalJson(mutationReceipt),
    mutationVerified: true,
    appliedResultSha256: entry.actualContentSha256,
    appliedAt: input.appliedAt ?? mutationReceipt.createdAt,
  }
  return {
    ok: true,
    artifact: { ...body, selfSha256: hashCanonicalJson(body) },
  }
}

export function verifyWorkspaceSelectiveApplyCompletion(
  artifact: CodevalancheWorkspaceSelectiveApplyCompletion,
): boolean {
  if (!artifact || typeof artifact !== "object") return false
  const { selfSha256, ...body } = artifact
  return typeof selfSha256 === "string"
    && SHA256_PATTERN.test(selfSha256)
    && hashCanonicalJson(body) === selfSha256
}

// Publishes the terminal chain artifact through the O0 activity owner. A
// refused chain records an explicit failure entry so a landed byte change can
// never silently masquerade as a verified apply-set completion.
export async function recordWorkspaceSelectiveApplyCompletion(input: {
  workspaceId: string
  workspaceRoot: string
  receipt: CodevalancheWorkspaceSelectiveApplyReceipt
  mutationReceipt: CodevalancheWorkspaceMutationReceipt | null | undefined
}): Promise<CodevalancheWorkspaceSelectiveApplyCompletionVerdict> {
  const verdict = buildWorkspaceSelectiveApplyCompletion({
    receipt: input.receipt,
    mutationReceipt: input.mutationReceipt,
  })
  if (verdict.ok) {
    await recordWorkspaceActivity({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      source: "file_operation",
      actor: "user",
      summary: `Applied reviewed hunk selection to ${verdict.artifact.path} (run ${verdict.artifact.runId}, result ${verdict.artifact.appliedResultSha256?.slice(0, 12) ?? "deleted"}, chain ${verdict.artifact.selfSha256.slice(0, 12)}).`,
      fileChanges: [],
      turnId: verdict.artifact.runId,
      metadata: { selectiveApplyCompletion: verdict.artifact },
    })
  } else {
    await recordWorkspaceActivity({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      source: "file_operation",
      actor: "user",
      summary: `Selective apply chain refused for ${input.receipt.path} (run ${input.receipt.runId}): ${verdict.reason}. The apply-set was not certified.`,
      fileChanges: [],
      turnId: input.receipt.runId,
      metadata: {
        selectiveApplyFailure: {
          kind: "review.apply_set_failed",
          reason: verdict.reason,
          path: input.receipt.path,
          runId: input.receipt.runId,
          diffSha256: input.receipt.diffSha256,
          receiptSignature: input.receipt.signature,
        },
      },
    })
  }
  return verdict
}

function hashCanonicalJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")
}

function signReceiptBody(body: Omit<CodevalancheWorkspaceSelectiveApplyReceipt, "signature">) {
  return createHmac("sha256", getReceiptAuthorityState().key)
    .update(canonicalReceiptBody(body), "utf8")
    .digest("hex")
}

function canonicalReceiptBody(body: Omit<CodevalancheWorkspaceSelectiveApplyReceipt, "signature">) {
  return JSON.stringify({
    version: body.version,
    workspaceId: body.workspaceId,
    conversationId: body.conversationId,
    runId: body.runId,
    path: body.path,
    snapshotId: body.snapshotId,
    action: body.action,
    diffSha256: body.diffSha256,
    beforeSha256: body.beforeSha256,
    afterSha256: body.afterSha256,
    hunkIds: body.hunkIds,
    choices: body.choices.map((choice) => ({ hunkId: choice.hunkId, decision: choice.decision })),
    proposalContentSha256: body.proposalContentSha256,
    expectedPreviousContentSha256: body.expectedPreviousContentSha256,
    issuedAt: body.issuedAt,
  })
}

function readReceiptShape(value: unknown): CodevalancheWorkspaceSelectiveApplyReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.signature !== "string" || !SHA256_PATTERN.test(record.signature)) return null
  const { signature, ...body } = record
  if (!isValidReceiptBody(body)) return null
  return { ...body, signature } as CodevalancheWorkspaceSelectiveApplyReceipt
}

function isValidReceiptBody(value: unknown): value is Omit<CodevalancheWorkspaceSelectiveApplyReceipt, "signature"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const knownKeys = new Set([
    "version", "workspaceId", "conversationId", "runId", "path", "snapshotId", "action",
    "diffSha256", "beforeSha256", "afterSha256", "hunkIds", "choices",
    "proposalContentSha256", "expectedPreviousContentSha256", "issuedAt",
  ])
  if (Object.keys(record).some((key) => !knownKeys.has(key))) return false
  const hasValidChoices = Array.isArray(record.choices)
    && record.choices.length > 0
    && record.choices.every((choice) =>
      choice
      && typeof choice === "object"
      && !Array.isArray(choice)
      && Object.keys(choice as object).length === 2
      && HUNK_ID_PATTERN.test((choice as Record<string, unknown>).hunkId as string)
      && ((choice as Record<string, unknown>).decision === "accepted"
        || (choice as Record<string, unknown>).decision === "rejected"))
  return record.version === RECEIPT_VERSION
    && typeof record.workspaceId === "string" && record.workspaceId.length > 0
    && typeof record.conversationId === "string" && record.conversationId.length > 0
    && typeof record.runId === "string" && record.runId.length > 0
    && typeof record.path === "string" && record.path.length > 0
    && typeof record.snapshotId === "string" && record.snapshotId.length > 0
    && (record.action === "write" || record.action === "create" || record.action === "delete")
    && typeof record.diffSha256 === "string" && SHA256_PATTERN.test(record.diffSha256)
    && (record.beforeSha256 === null
      || (typeof record.beforeSha256 === "string" && SHA256_PATTERN.test(record.beforeSha256)))
    && (record.afterSha256 === null
      || (typeof record.afterSha256 === "string" && SHA256_PATTERN.test(record.afterSha256)))
    && Array.isArray(record.hunkIds)
    && record.hunkIds.length > 0
    && record.hunkIds.every((hunkId) => typeof hunkId === "string" && HUNK_ID_PATTERN.test(hunkId))
    && hasValidChoices
    && (record.proposalContentSha256 === null
      || (typeof record.proposalContentSha256 === "string" && SHA256_PATTERN.test(record.proposalContentSha256)))
    && typeof record.expectedPreviousContentSha256 === "string"
    && (record.expectedPreviousContentSha256 === "absent"
      || SHA256_PATTERN.test(record.expectedPreviousContentSha256))
    && typeof record.issuedAt === "string"
    && Number.isFinite(Date.parse(record.issuedAt))
}

function timingSafeHexEqual(left: string, right: string) {
  if (!SHA256_PATTERN.test(left) || !SHA256_PATTERN.test(right)) return false
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"))
}
