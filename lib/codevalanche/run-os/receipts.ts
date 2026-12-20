import type {
  CodevalancheRunContext,
  CodevalancheRunId,
  CodevalancheRunPermissionMode,
} from "./contracts.ts"

const CODEVALANCHE_RUN_RECEIPT_KINDS = [
  "context",
  "policy",
  "capability",
  "model_routing",
  "evidence",
  "verification",
  "diff_review",
  "support_bundle",
] as const

type CodevalancheRunReceiptKind = (typeof CODEVALANCHE_RUN_RECEIPT_KINDS)[number]

type CodevalancheRunReceiptStatus = "available" | "placeholder" | "unavailable"

type CodevalancheRunReceiptAvailability = {
  status: CodevalancheRunReceiptStatus
  reason: string | null
}

type CodevalancheRunReceiptBase<TKind extends string = CodevalancheRunReceiptKind> = {
  receiptId: string
  runId: CodevalancheRunId
  kind: TKind
  generatedAt: string
  availability: CodevalancheRunReceiptAvailability
  source: "codevalanche_run_context" | "not_collected" | "future_store"
}

type CodevalancheRunContextReceipt = CodevalancheRunReceiptBase<"context"> & {
  workspaceId: string
  conversationId: string
  filesUsed: string[] | null
  searches: string[] | null
  commands: string[] | null
  tokenPercent: number | null
  omittedOrTruncated: string[] | null
  pinnedOrRemoved: string[] | null
}

type CodevalancheRunPolicyReceipt = CodevalancheRunReceiptBase<"policy"> & {
  permissionMode: CodevalancheRunPermissionMode
  localCloudBoundary: "unknown" | "local" | "cloud" | "mixed"
  approvals: string[] | null
  savedGrantsKnown: boolean
  oneTimeGrantsKnown: boolean
}

type CodevalancheRunCapabilityReceipt = CodevalancheRunReceiptBase<"capability"> & {
  capabilitiesKnown: boolean
  capabilities: string[] | null
  offlineCloudStatus: "unknown" | "offline" | "cloud" | "mixed"
  contextWindow: number | null
}

export type CodevalancheRunModelRoutingReceipt = CodevalancheRunReceiptBase<"model_routing"> & {
  selectedModelId: string | null
  routingReason: string | null
  fallbackChain: string[] | null
  codeLeavesDevice: boolean | null
}

type CodevalancheRunEvidenceReceipt = CodevalancheRunReceiptBase<"evidence"> & {
  evidenceIds: string[]
  evidenceCount: number
  codeBearingFields: string[]
  redacted: boolean
}

type CodevalancheRunVerificationReceipt = CodevalancheRunReceiptBase<"verification"> & {
  checks: {
    id: string
    label: string
    status: "passed" | "failed" | "warning" | "unknown"
    code: string | null
  }[]
}

type CodevalancheRunDiffReviewReceipt = CodevalancheRunReceiptBase<"diff_review"> & {
  artifactIds: string[]
  changedPaths: string[]
  diffSha256: string | null
  decision: "pending" | "approved" | "rejected" | "applied" | "discarded" | null
  codeBearingFields: string[]
  redacted: boolean
}

type CodevalancheRunSupportBundleReceipt = CodevalancheRunReceiptBase<"support_bundle"> & {
  bundleId: string
  format: "codevalanche.run_support_bundle.v1"
  redactionLevel:
    | "metadata_only"
    | "content_redacted"
    | "content_redacted_with_consented_attachments"
  includedAttachmentKinds: string[]
}

type CodevalancheRunReceipt =
  | CodevalancheRunContextReceipt
  | CodevalancheRunPolicyReceipt
  | CodevalancheRunCapabilityReceipt
  | CodevalancheRunModelRoutingReceipt
  | CodevalancheRunEvidenceReceipt
  | CodevalancheRunVerificationReceipt
  | CodevalancheRunDiffReviewReceipt
  | CodevalancheRunSupportBundleReceipt

export type CodevalancheRunReceiptSet = {
  runId: CodevalancheRunId
  generatedAt: string
  context: CodevalancheRunContextReceipt
  policy: CodevalancheRunPolicyReceipt
  capability: CodevalancheRunCapabilityReceipt
  modelRouting: CodevalancheRunModelRoutingReceipt
  evidence: CodevalancheRunEvidenceReceipt
  verification: CodevalancheRunVerificationReceipt
  diffReview: CodevalancheRunDiffReviewReceipt
  supportBundle: CodevalancheRunSupportBundleReceipt
}

export type RunReceiptBuilderInput = {
  runId: CodevalancheRunId
  context: CodevalancheRunContext
  generatedAt: string
  generationId: string
  known?: {
    filesUsed?: string[]
    searches?: string[]
    commands?: string[]
    approvals?: string[]
    capabilities?: string[]
    selectedModelId?: string | null
    inputTokens?: number | null
    outputTokens?: number | null
  }
}

export type RunReceiptBuilder = {
  build(input: RunReceiptBuilderInput): CodevalancheRunReceiptSet
}

export function buildCodevalancheRunReceiptSet(input: RunReceiptBuilderInput): CodevalancheRunReceiptSet {
  const generatedAt = input.generatedAt
  const runId = input.runId
  const known = input.known || {}
  const generationId = requireReceiptGenerationId(input.generationId)
  const placeholder = placeholderAvailability("not_collected")
  const receipts: CodevalancheRunReceiptSet = {
    runId,
    generatedAt,
    context: {
      ...receiptBase(runId, "context", generatedAt, generationId, known.filesUsed || known.searches || known.commands
        ? { status: "available", reason: null }
        : placeholder),
      workspaceId: input.context.workspaceId,
      conversationId: input.context.conversationId,
      filesUsed: known.filesUsed || null,
      searches: known.searches || null,
      commands: known.commands || null,
      tokenPercent: null,
      omittedOrTruncated: null,
      pinnedOrRemoved: null,
    },
    policy: {
      ...receiptBase(runId, "policy", generatedAt, generationId, {
        status: "placeholder",
        reason: "policy_snapshot_not_collected",
      }),
      permissionMode: input.context.permissionMode,
      localCloudBoundary: "unknown",
      approvals: known.approvals || null,
      savedGrantsKnown: false,
      oneTimeGrantsKnown: false,
    },
    capability: {
      ...receiptBase(runId, "capability", generatedAt, generationId, known.capabilities
        ? { status: "available", reason: null }
        : placeholder),
      capabilitiesKnown: Boolean(known.capabilities),
      capabilities: known.capabilities || null,
      offlineCloudStatus: "unknown",
      contextWindow: null,
    },
    modelRouting: {
      ...receiptBase(runId, "model_routing", generatedAt, generationId, {
        status: input.context.modelId || known.selectedModelId ? "placeholder" : "unavailable",
        reason: "routing_receipt_not_collected",
      }),
      selectedModelId: known.selectedModelId ?? input.context.modelId,
      routingReason: null,
      fallbackChain: null,
      codeLeavesDevice: null,
    },
    evidence: {
      ...receiptBase(runId, "evidence", generatedAt, generationId, {
        status: "placeholder",
        reason: "evidence_index_not_collected",
      }),
      evidenceIds: [],
      evidenceCount: 0,
      codeBearingFields: ["content"],
      redacted: true,
    },
    verification: {
      ...receiptBase(runId, "verification", generatedAt, generationId, {
        status: "placeholder",
        reason: "verification_checks_not_collected",
      }),
      checks: [],
    },
    diffReview: {
      ...receiptBase(runId, "diff_review", generatedAt, generationId, {
        status: "placeholder",
        reason: "diff_review_not_collected",
      }),
      artifactIds: [],
      changedPaths: [],
      diffSha256: null,
      decision: null,
      codeBearingFields: ["diff"],
      redacted: true,
    },
    supportBundle: {
      ...receiptBase(runId, "support_bundle", generatedAt, generationId, {
        status: "placeholder",
        reason: "support_bundle_not_collected",
      }),
      bundleId: `support_bundle:${runId}`,
      format: "codevalanche.run_support_bundle.v1",
      redactionLevel: "metadata_only",
      includedAttachmentKinds: [],
    },
  }
  return bindCodevalancheRunReceiptSetIdentity(receipts, generationId)
}

function receiptBase<TKind extends CodevalancheRunReceipt["kind"]>(
  runId: CodevalancheRunId,
  kind: TKind,
  generatedAt: string,
  generationId: string,
  availability: CodevalancheRunReceiptAvailability,
): CodevalancheRunReceiptBase<TKind> {
  return {
    receiptId: `${kind}:${runId}:${generationId}`,
    runId,
    kind,
    generatedAt,
    availability,
    source: availability.status === "available" ? "codevalanche_run_context" : "not_collected",
  }
}

function bindCodevalancheRunReceiptSetIdentity(
  receipts: CodevalancheRunReceiptSet,
  generationId: string,
): CodevalancheRunReceiptSet {
  return {
    runId: receipts.runId,
    generatedAt: receipts.generatedAt,
    context: bindCodevalancheRunReceiptIdentity(receipts.context, generationId),
    policy: bindCodevalancheRunReceiptIdentity(receipts.policy, generationId),
    capability: bindCodevalancheRunReceiptIdentity(receipts.capability, generationId),
    modelRouting: bindCodevalancheRunReceiptIdentity(receipts.modelRouting, generationId),
    evidence: bindCodevalancheRunReceiptIdentity(receipts.evidence, generationId),
    verification: bindCodevalancheRunReceiptIdentity(receipts.verification, generationId),
    diffReview: bindCodevalancheRunReceiptIdentity(receipts.diffReview, generationId),
    supportBundle: bindCodevalancheRunReceiptIdentity(receipts.supportBundle, generationId),
  }
}

function bindCodevalancheRunReceiptIdentity<TReceipt extends CodevalancheRunReceipt>(
  receipt: TReceipt,
  generationId: string,
): TReceipt {
  const { receiptId: _receiptId, ...body } = receipt
  const bodyFingerprint = stableReceiptGenerationFingerprint(JSON.stringify(body))
  return {
    ...receipt,
    receiptId: `${receipt.kind}:${receipt.runId}:${encodeURIComponent(generationId)}:${bodyFingerprint}`,
  }
}

function requireReceiptGenerationId(value: string): string {
  const normalized = typeof value === "string" ? value.trim() : ""
  if (!normalized || normalized.length > 128 || [...normalized].some(isControlCharacter)) {
    throw new Error("receipt_generation_id_required")
  }
  return normalized
}

function isControlCharacter(character: string): boolean {
  const code = character.charCodeAt(0)
  return code <= 31 || code === 127
}

function stableReceiptGenerationFingerprint(value: string): string {
  const hashes = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35]
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    for (let lane = 0; lane < hashes.length; lane += 1) {
      const mixed = (hashes[lane] ?? 0) ^ code ^ (lane * 0x45d9f3b)
      hashes[lane] = Math.imul(mixed, 0x01000193) >>> 0
    }
  }
  return hashes.map((hash) => hash.toString(16).padStart(8, "0")).join("")
}

function placeholderAvailability(reason: string): CodevalancheRunReceiptAvailability {
  return { status: "placeholder", reason }
}
