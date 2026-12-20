import type { CodevalancheAgentProviderRequest, CodevalancheAgentProviderResult } from "../../agent/codevalancheAgentPlatformKernel.ts"
import { summarizeCodevalancheContinueLocalMessage } from "../codevalancheContinueLocalSummary.ts"
import { createHash } from "node:crypto"
import { stripCodevalancheVoiceTurnInstruction } from "../../codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { assertFullContinuationBinding, assertFullContinuationMaterialization, assertFullContinuationMaterialsDelivered } from "../codevalancheFullContinuationContext.ts"
import type { ConversationHandoffDelivery } from "../../agent/codevalancheConversationHandoffDelivery.ts"
import { CONVERSATION_HANDOFF_MAX_COVERED_MESSAGE_IDS } from "../../agent/codevalancheConversationHandoffDelivery.ts"
import type { AcceptedAttachmentReference, AcceptedAttachmentScope } from "../../agent/codevalancheAcceptedAttachmentSnapshot.ts"
import type { CodevalancheDesktopNativeAttachment } from "./codevalancheDesktopNativeAttachments.ts"
export type { ConversationHandoffDelivery } from "../../agent/codevalancheConversationHandoffDelivery.ts"

export type ConversationHandoffDestination = {
  readonly harnessId: string
  readonly connectionId: string
  readonly driverId: string
}
/** A canonical accepted-material record from the verified journal reader
 * (never a picker, UI row or claimed receipt). The source identity and digest
 * are kept so a target adapter can re-authorize the exact selected bytes. */
type ConversationHandoffAcceptedMaterial = {
  readonly toolCallId: string
  readonly snapshotDigest: string
  readonly source: AcceptedAttachmentScope
  readonly attachments: readonly AcceptedAttachmentReference[]
}
type ConversationHandoffMaterialIssue = { readonly runId: string; readonly messageId: string | null; readonly reason: string }
export type ConversationHandoffMessage = {
  readonly id: string
  readonly runId: string
  readonly role: "user" | "assistant"
  readonly body: string
  readonly createdAt: string
  readonly destination: ConversationHandoffDestination
  readonly nativeAccepted: boolean
  /** Steer/material parts never advance imported text's native watermark. */
  readonly source?: "steer" | "material" | "dispatch"
  /** Server history status; never user text or a grant to read a file. */
  readonly materialIssue?: "accepted_material_manifest_missing"
  /** Present only on a verified accepted-material record (source "material"). */
  readonly acceptedMaterial?: ConversationHandoffAcceptedMaterial
  readonly nativeSessionId?: string | null
  /** The run's non-reversible session key (see `readCodevalancheConversationHandoffSessionKey`). */
  readonly nativeSessionKey?: string | null
  readonly changedPaths?: readonly string[]
  readonly delivery?: ConversationHandoffDelivery
}
export type ConversationHandoffInput = {
  readonly messages: readonly ConversationHandoffMessage[]
  readonly destination: ConversationHandoffDestination
  readonly currentRunId: string
  readonly currentPrompt: string
  readonly windowTokens: number | null
  readonly activeContextTokens?: number | null
  /** undefined: preliminary binding; null: a new native session. */
  readonly nativeSessionId?: string | null
  readonly estimatedWindow?: boolean
  /** #52: the window is the harness's own default (a vendor gateway, an uncatalogued model), not a report about the model. */
  readonly windowSource?: "harness_default"
  /** The canonical reader's material issues: readback status, never prompt text or coverage. */
  readonly materialIssues?: readonly ConversationHandoffMaterialIssue[]
  readonly nativeWindows?: readonly {
    readonly nativeSessionId: string
    readonly observedAt: string
    readonly windowTokens: number | null
    readonly activeContextTokens: number
    readonly windowSource?: "harness_default"
  }[]
}
const sameDestination = (a: ConversationHandoffDestination, b: ConversationHandoffDestination) =>
  a.harnessId === b.harnessId && a.connectionId === b.connectionId && a.driverId === b.driverId
const bytes = (text: string) => Buffer.byteLength(text, "utf8")
const positive = (value: number | null | undefined) => Number.isSafeInteger(value) && (value ?? 0) > 0 ? value as number : null
const compareChronology = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
export function hashCodevalancheConversationHandoffSessionId(nativeSessionId: string) {
  return createHash("sha256").update("codevalanche.conversation-handoff-session.v1\0").update(nativeSessionId).digest("hex")
}

/**
 * #43: Claude's session id is redacted from durable evidence. The collector
 * writes this field beside the redacted `session_id` of the run's own init
 * frame: the same non-reversible key the delivery receipt carries, never the id.
 */
export const CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD = "codevalanche_session_fingerprint"
export function isCodevalancheConversationHandoffSessionKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
}
/** A redaction marker (`[codevalanche-control-plane-redacted]`, ...) names no session. */
export function isCodevalancheRedactedNativeSessionId(value: string) {
  return /\[[^\]]*redacted[^\]]*\]/iu.test(value)
}
/** The key of a raw native session id, or null when the value names no session. */
export function readCodevalancheConversationHandoffSessionKey(nativeSessionId: unknown): string | null {
  return typeof nativeSessionId === "string" && nativeSessionId.trim() && !isCodevalancheRedactedNativeSessionId(nativeSessionId)
    ? hashCodevalancheConversationHandoffSessionId(nativeSessionId)
    : null
}
const readMessageSessionKey = (message: ConversationHandoffMessage) => message.delivery?.nativeSessionId
  ?? (isCodevalancheConversationHandoffSessionKey(message.nativeSessionKey) ? message.nativeSessionKey : null)
  ?? readCodevalancheConversationHandoffSessionKey(message.nativeSessionId)

/** #109/B5 (owner): the history crosses between two neutral labels only, with
 * no rule-like wording and no numbers; when nothing fits, nothing is sent. */
const CODEVALANCHE_CONVERSATION_HANDOFF_OPEN = "[Earlier conversation history]"
const CODEVALANCHE_CONVERSATION_HANDOFF_CLOSE = "[End of earlier conversation history]"
type ConversationHandoffWindowLabel = "estimated" | "harness default" | "observed"
export type ConversationHandoffMaterialization = {
  readonly windowTokens: number
  readonly windowLabel: ConversationHandoffWindowLabel
  readonly budgetTokens: number
  readonly omittedMessages: number
  readonly pendingMessages: number
  readonly coveredMessageIds: readonly string[]
  readonly omittedMessageIds: readonly string[]
  /** Only when accepted material was selected: the material message ids that crossed. */
  readonly materialMessageIds?: readonly string[]
  /** Only when the canonical reader reported issues for other runs. */
  readonly materialIssues?: readonly ConversationHandoffMaterialIssue[]
}
export type ConversationHandoffSelectedMaterial = ConversationHandoffAcceptedMaterial & { readonly messageId: string; readonly runId: string; readonly acceptedAt: string }
/** Server-bound re-authorization of the selected materials for the target run. */
export type ConversationHandoffMaterialResolver = (selected: readonly ConversationHandoffSelectedMaterial[]) => Promise<{
  readonly attachments: readonly CodevalancheDesktopNativeAttachment[]
  readonly refused: readonly { readonly messageId: string; readonly reason: string }[]
}>

/** A UTF-8 byte per token is deliberately an upper bound, including non-Latin text.
 * Keep at least half the destination window for native instructions/output, and
 * subtract retained native context and the entire current request before adding
 * history. History may take up to a quarter of the destination window: it
 * scales with that window (a small local model and a 1M cloud model alike),
 * with no fixed cap of its own. The unknown-window fallback is explicitly an
 * internal estimate. */
export function buildCodevalancheConversationHandoff(input: ConversationHandoffInput) {
  const estimated = positive(input.windowTokens) === null || Boolean(input.estimatedWindow)
  const window = positive(input.windowTokens) ?? 16_384
  const measured = positive(input.activeContextTokens) ?? 0
  // #52: an ESTIMATED window the session's own measurement already exceeds is
  // disproven (the real window is larger and unknown), so that measurement says
  // nothing about the room left. Live, 400k retained tokens against the 16 384
  // default made every budget 0. An observed window keeps its measurement.
  const active = estimated && measured >= window ? 0 : measured
  const reserve = Math.max(1024, Math.floor(window / 2))
  const budgetTokens = Math.max(0, Math.min(Math.floor(window / 4), window - active - reserve - bytes(input.currentPrompt)))
  const allAccepted = input.messages.filter(message => message.nativeAccepted)
    .sort(compareChronology)
  const accepted = allAccepted.filter(message => message.runId !== input.currentRunId)
  const nativeSessionKey = input.nativeSessionId === undefined || input.nativeSessionId === null ? input.nativeSessionId : readCodevalancheConversationHandoffSessionKey(input.nativeSessionId)
  // #43: a turn whose session was REDACTED (written before Claude sessions were
  // fingerprinted: only the placeholder survives) had a session that cannot be
  // named; on a resumed session it is that session's own, never "another
  // session". A known key must match; a turn that recorded no identity at all
  // stays foreign, and a new native session (null) owns nothing.
  const owns = (message: ConversationHandoffMessage) => {
    if (!sameDestination(message.destination, input.destination)) return false
    if (nativeSessionKey === undefined) return true
    if (nativeSessionKey === null) return false
    const key = readMessageSessionKey(message)
    return key === null
      ? typeof message.nativeSessionId === "string" && isCodevalancheRedactedNativeSessionId(message.nativeSessionId)
      : key === nativeSessionKey
  }
  // The user row marks the dispatch, not the later assistant completion: answers
  // arriving after that dispatch still need to cross on the next submission.
  const ownTurns = allAccepted.filter(message => message.role === "user" && (!message.source || message.source === "dispatch") && owns(message))
  const lastOwnTurn = ownTurns.at(-1)
  const delivery = ownTurns.map(message => message.delivery).filter(value => value?.through).at(-1)
  const receipts = ownTurns.flatMap(message => message.delivery ? [message.delivery] : [])
  const hasCoverage = receipts.some(receipt => receipt.format === "codevalanche.conversation_handoff_delivery.v2")
  const covered = new Set(receipts.flatMap(receipt => receipt.format === "codevalanche.conversation_handoff_delivery.v2" ? receipt.coveredMessageIds : []))
  const cutoffDelivery = hasCoverage ? receipts.filter(receipt => receipt.format === "codevalanche.conversation_handoff_delivery.v1" && receipt.through).at(-1) : delivery
  const cutoff = cutoffDelivery?.through?.createdAt ?? (receipts.length ? undefined : lastOwnTurn?.createdAt)
  const seen = new Set<string>()
  const delta = accepted.filter(message => message.source !== "dispatch" && !owns(message)
    && !covered.has(message.id)
    && ((message.source === "material" && !message.acceptedMaterial) || !cutoff || message.createdAt >= cutoff)
    && ((message.source === "material" && !message.acceptedMaterial) || !cutoffDelivery?.through || compareChronology(message, cutoffDelivery.through) > 0)
    && !seen.has(message.id) && Boolean(seen.add(message.id)))
  // #109/B5: the window, its source and the budget are readback, never prompt text.
  const windowLabel: ConversationHandoffWindowLabel = estimated ? "estimated" : input.windowSource === "harness_default" ? "harness default" : "observed"
  const result = { currentPrompt: input.currentPrompt, context: "", budgetTokens, windowTokens: window, windowLabel, omittedMessages: 0, pendingMessages: delta.length,
    coveredMessageIds: [] as string[], omittedMessageIds: [] as string[], selectedMaterials: [] as ConversationHandoffSelectedMaterial[],
    through: accepted.at(-1) ? { createdAt: accepted.at(-1)!.createdAt, id: accepted.at(-1)!.id } : null }
  if (!delta.length || !budgetTokens) return result
  // A person's message never takes the hidden hands-free instruction along (12 Nov 2026; `words` in native_plans_context.rs).
  const words = (message: ConversationHandoffMessage): ConversationHandoffMessage => message.role === "user" && typeof message.body === "string" ? { ...message, body: stripCodevalancheVoiceTurnInstruction(message.body) } : message
  const serialize = (message: ConversationHandoffMessage) => JSON.stringify({ role: message.role, createdAt: message.createdAt, text: words(message).body,
    ...(message.materialIssue ? { materialIssue: message.materialIssue } : {}), ...(message.changedPaths?.length ? { changedPaths: message.changedPaths } : {}),
    // Metadata of the accepted files only; bytes cross through the target adapter's re-authorized materializer.
    ...(message.acceptedMaterial ? { attachments: message.acceptedMaterial.attachments.map(file => ({ fileName: file.fileName, mimeType: file.mimeType, kind: file.kind, sizeBytes: file.sizeBytes })) } : {}) })
  const selected: string[] = []
  // Two neutral labels and one newline per line; whole recent messages only.
  let size = bytes(CODEVALANCHE_CONVERSATION_HANDOFF_OPEN) + bytes(CODEVALANCHE_CONVERSATION_HANDOFF_CLOSE) + 1
  const local = ["creator-local", "codevalanche-local", "lmstudio", "openai-compatible-local"].includes(input.destination.driverId)
  const overflow = local && size + delta.reduce((total, message) => total + bytes(serialize(message)) + 1, 0) > budgetTokens
  // A long conversation must not divide every summary below its metadata
  // overhead: retain recent whole messages and budget for useful excerpts.
  const share = Math.max(0, Math.floor((budgetTokens - size) / Math.min(delta.length, 4)) - 1)
  for (let index = delta.length - 1; index >= 0; index--) {
    const full = serialize(delta[index]!)
    const summarized = overflow && bytes(full) > share && delta[index]!.source !== "material" && !delta[index]!.materialIssue
    const text = summarized ? summarizeCodevalancheContinueLocalMessage(words(delta[index]!), share) : full
    if (text === null) { result.omittedMessages++; result.omittedMessageIds.unshift(delta[index]!.id); continue }
    const cost = bytes(text) + 1
    if (size + cost > budgetTokens || selected.length >= CONVERSATION_HANDOFF_MAX_COVERED_MESSAGE_IDS) {
      result.omittedMessages++; result.omittedMessageIds.unshift(delta[index]!.id); continue
    }
    selected.unshift(text)
    // A status can cross while the missing material itself remains uncovered.
    // Existing v2 receipts retain that omission without replaying covered text.
    if (summarized || delta[index]!.materialIssue) { result.omittedMessages++; result.omittedMessageIds.unshift(delta[index]!.id) }
    else {
      result.coveredMessageIds.unshift(delta[index]!.id)
      const material = delta[index]!.acceptedMaterial
      if (material) result.selectedMaterials.unshift(Object.freeze({ ...material, messageId: delta[index]!.id, runId: delta[index]!.runId, acceptedAt: delta[index]!.createdAt }))
    }
    size += cost
  }
  if (!selected.length) return result
  const context = `${CODEVALANCHE_CONVERSATION_HANDOFF_OPEN}\n${selected.join("\n")}\n${CODEVALANCHE_CONVERSATION_HANDOFF_CLOSE}`
  if (bytes(context) <= budgetTokens) result.context = context
  else result.selectedMaterials = []
  return result
}

type NativeContext = { nativeSessionId?: string | null; freshSession?: boolean; windowTokens?: number | null; activeContextTokens?: number | null }
const bindings = new WeakMap<CodevalancheAgentProviderRequest, { context?: string; prompt: string; plan?: ConversationHandoffInput; delivery?: ConversationHandoffDelivery; accepted?: boolean; materialized?: ConversationHandoffMaterialization; selectedMaterials?: readonly ConversationHandoffSelectedMaterial[]; materialResolver?: ConversationHandoffMaterialResolver; materialAttempted?: boolean }>()
/**
 * A refusal that the same target session would repeat on every later turn
 * (the target model cannot take the modality, the bytes are gone, the record
 * no longer matches, the adapter has no byte channel). The material's text and
 * file metadata already crossed in the context, so it is settled for that
 * session: covered in the receipt, with its issue kept explicit. Every other
 * refusal (history/workspace unavailable, authorization, a thrown resolver,
 * no bound resolver) stays uncovered and is offered again.
 */
const SETTLED_MATERIAL_REFUSALS = new Set(["attachment_image_modality_unsupported", "attachment_material_unavailable", "attachment_receipt_mismatch",
  "attachment_scope_invalid", "attachment_snapshot_conflict", "attachment_handoff_target_unsupported"])
function settleCodevalancheConversationHandoffMaterials(binding: NonNullable<ReturnType<typeof bindings.get>>, selected: readonly ConversationHandoffSelectedMaterial[],
  refused: ReadonlyMap<string, string>) {
  const delivered = selected.filter(material => !refused.has(material.messageId)).map(material => material.messageId)
  const settled = selected.filter(material => refused.has(material.messageId) && SETTLED_MATERIAL_REFUSALS.has(refused.get(material.messageId)!)).map(material => material.messageId)
  const retry = [...refused.keys()].filter(id => !settled.includes(id))
  const covered = [...delivered, ...settled]
  binding.selectedMaterials = Object.freeze(selected.filter(material => !refused.has(material.messageId)))
  if (binding.materialized) binding.materialized = { ...binding.materialized,
    coveredMessageIds: [...binding.materialized.coveredMessageIds, ...covered],
    omittedMessages: binding.materialized.omittedMessages + retry.length,
    omittedMessageIds: [...binding.materialized.omittedMessageIds, ...retry],
    ...(delivered.length ? { materialMessageIds: delivered } : { materialMessageIds: undefined }),
    ...(refused.size ? { materialIssues: [...(binding.materialized.materialIssues ?? []),
      ...selected.filter(material => refused.has(material.messageId)).map(material => ({ runId: material.runId, messageId: material.messageId, reason: refused.get(material.messageId)! }))] } : {}) }
  if (binding.materialized && !binding.materialized.materialMessageIds) delete (binding.materialized as { materialMessageIds?: unknown }).materialMessageIds
  if (binding.delivery?.format === "codevalanche.conversation_handoff_delivery.v2") binding.delivery = { ...binding.delivery,
    coveredMessageIds: [...binding.delivery.coveredMessageIds, ...covered] }
}
function isCodevalancheConversationHandoffResume(request: CodevalancheAgentProviderRequest, prompt: string) {
  return Boolean(request.userQuestionResume) || /^\s*\/\S/u.test(prompt)
}
export function bindCodevalancheConversationHandoffPlan(request: CodevalancheAgentProviderRequest, plan: ConversationHandoffInput, materialResolver?: ConversationHandoffMaterialResolver) {
  bindings.set(request, { plan, prompt: plan.currentPrompt, ...(materialResolver ? { materialResolver } : {}) })
}
export function readCodevalancheConversationHandoffPrompt(request: CodevalancheAgentProviderRequest, fallback: string, native: NativeContext = {}) {
  const binding = bindings.get(request)
  assertFullContinuationBinding(request, Boolean(binding?.plan), isCodevalancheConversationHandoffResume(request, binding?.prompt ?? fallback))
  if (!binding || isCodevalancheConversationHandoffResume(request, binding.prompt)) return fallback
  // Admission still sees the raw current turn. Session and actual loaded window
  // are known only at the provider's final prompt materialization.
  if (binding.plan && !("nativeSessionId" in native)) return binding.prompt
  const measured = !native.freshSession && native.nativeSessionId ? binding.plan?.nativeWindows
    ?.filter(report => report.nativeSessionId === hashCodevalancheConversationHandoffSessionId(native.nativeSessionId!))
    .sort((a, b) => a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 : 0).at(-1) : undefined
  const built = binding.plan ? buildCodevalancheConversationHandoff({ ...binding.plan, ...native,
    activeContextTokens: "activeContextTokens" in native ? native.activeContextTokens : measured?.activeContextTokens ?? binding.plan.activeContextTokens,
    ...(native.freshSession ? { nativeSessionId: null, activeContextTokens: 0 } : {}),
    windowTokens: "windowTokens" in native ? native.windowTokens ?? null : measured?.windowTokens ?? binding.plan.windowTokens,
    estimatedWindow: "windowTokens" in native ? !positive(native.windowTokens) : measured?.windowTokens ? false : binding.plan.estimatedWindow,
    windowSource: "windowTokens" in native ? undefined : measured?.windowTokens ? measured.windowSource : binding.plan.windowSource }) : null
  const context = built?.context ?? binding.context
  const issues = binding.plan?.materialIssues ?? []
  if (built) assertFullContinuationMaterialization(request, built, issues)
  // A selected material is covered only after the target adapter delivered its
  // re-authorized bytes (materializeCodevalancheConversationHandoffAttachments);
  // until then it stays uncovered and recoverable, never falsely delivered.
  const unconfirmed = new Set(context && built ? built.selectedMaterials.map(material => material.messageId) : [])
  const coveredMessageIds = built ? built.coveredMessageIds.filter(id => !unconfirmed.has(id)) : []
  if (built) binding.materialized = { windowTokens: built.windowTokens, windowLabel: built.windowLabel, budgetTokens: built.budgetTokens,
    omittedMessages: built.omittedMessages, pendingMessages: built.pendingMessages, coveredMessageIds, omittedMessageIds: built.omittedMessageIds,
    ...(context && built.selectedMaterials.length ? { materialMessageIds: built.selectedMaterials.map(material => material.messageId) } : {}),
    ...(issues.length ? { materialIssues: issues.map(issue => ({ ...issue })) } : {}) }
  if (built) binding.selectedMaterials = context ? Object.freeze([...built.selectedMaterials]) : Object.freeze([])
  if ("nativeSessionId" in native && built) binding.delivery = {
    ...(built.omittedMessages > 0 || unconfirmed.size ? { format: "codevalanche.conversation_handoff_delivery.v2" as const, coveredMessageIds }
      : { format: "codevalanche.conversation_handoff_delivery.v1" as const }),
    nativeSessionId: native.nativeSessionId ? hashCodevalancheConversationHandoffSessionId(native.nativeSessionId) : "",
    through: context || !built.pendingMessages ? built.through : null }
  return context ? `${context}\n\n${binding.prompt}` : binding.plan ? binding.prompt : fallback
}
/** The window, budget and omissions of the last native materialization (never prompt text). */
export function readCodevalancheConversationHandoffMaterialization(request: CodevalancheAgentProviderRequest): ConversationHandoffMaterialization | null {
  return bindings.get(request)?.materialized ?? null
}
/**
 * The target adapter's only path to the selected materials' bytes: the
 * server-bound resolver re-reads the canonical record and re-authorizes the
 * exact references for this run. Delivered materials gain coverage; refused
 * ones stay uncovered with an explicit issue. Never throws; no resolver means
 * nothing is delivered and nothing is covered.
 */
export async function materializeCodevalancheConversationHandoffAttachments(request: CodevalancheAgentProviderRequest): Promise<readonly CodevalancheDesktopNativeAttachment[]> {
  const binding = bindings.get(request)
  const selected = binding?.selectedMaterials ?? []
  if (binding) binding.materialAttempted = true
  if (!binding || !selected.length) return []
  let result: Awaited<ReturnType<ConversationHandoffMaterialResolver>>
  try {
    result = binding.materialResolver ? await binding.materialResolver(selected)
      : { attachments: [], refused: selected.map(material => ({ messageId: material.messageId, reason: "attachment_handoff_resolver_unavailable" })) }
  } catch (error) {
    result = { attachments: [], refused: selected.map(material => ({ messageId: material.messageId, reason: error instanceof Error ? error.message : "attachment_handoff_material_unavailable" })) }
  }
  settleCodevalancheConversationHandoffMaterials(binding, selected, new Map(result.refused.map(item => [item.messageId, item.reason] as const)))
  assertFullContinuationMaterialsDelivered(request, result.refused, selected.reduce((count, material) => count + material.attachments.length, 0), result.attachments.filter(Boolean).length)
  return Object.freeze(result.attachments.filter(file => file !== null))
}
/** Called only at the adapter's native prompt acceptance, never at preparation,
 * thread creation, model selection, or a question/approval control operation. */
export function markCodevalancheConversationHandoffAccepted(request: CodevalancheAgentProviderRequest, nativeSessionId?: string | null,
  recordEvidence?: (input: { kind: "artifact"; content: string }) => void) {
  const binding = bindings.get(request)
  if (binding?.delivery && !isCodevalancheConversationHandoffResume(request, binding.prompt)) {
    // An adapter with no byte channel (it never materialized) accepted the
    // material's text and metadata only; that refusal is settled, not retried.
    if (!binding.accepted && !binding.materialAttempted && binding.selectedMaterials?.length) settleCodevalancheConversationHandoffMaterials(binding, binding.selectedMaterials,
      new Map(binding.selectedMaterials.map(material => [material.messageId, "attachment_handoff_target_unsupported"] as const)))
    if (nativeSessionId) binding.delivery = { ...binding.delivery, nativeSessionId: hashCodevalancheConversationHandoffSessionId(nativeSessionId) }
    if (binding.delivery.nativeSessionId && !binding.accepted) {
      binding.accepted = true
      recordEvidence?.({ kind: "artifact", content: JSON.stringify(binding.delivery) })
    }
  }
}
/** Persist the delivery cursor in the run's existing tool result journal. */
export function withCodevalancheConversationHandoffDelivery(request: CodevalancheAgentProviderRequest, result: CodevalancheAgentProviderResult): CodevalancheAgentProviderResult {
  const binding = bindings.get(request)
  if (!binding?.accepted || !binding.delivery) return result
  // Material refusals ride beside the receipt as durable run readback (never prompt text, never coverage).
  const materialIssues = binding.materialized?.materialIssues
  return { ...result, output: { ...(result.output && typeof result.output === "object" ? result.output : {}), conversationHandoffDelivery: binding.delivery,
    ...(materialIssues?.length ? { conversationHandoffMaterialIssues: materialIssues.map(issue => ({ ...issue })) } : {}) } }
}
