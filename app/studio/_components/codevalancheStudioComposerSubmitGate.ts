/**
 * THE composer submit rule, in one place.
 *
 * The panel asks this question twice on every render — once for the send
 * button's `disabled`, once for the Enter key against the textarea's LIVE value,
 * which React state has not caught up with yet. Those are two different prompt
 * texts and the same list of conditions; the list used to be written out twice
 * (audit 2026-09-11 #20) and held in step only by whoever edited it last.
 *
 * Pure and prop-free on purpose: it is the one thing both call sites read, and
 * a test can state the rule without mounting a composer.
 */
import type { CodevalancheRunModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheNativePermissionHarnessId, normalizeCodevalancheNativePermission } from "../../../lib/ai/codevalancheNativePermission.ts"

export function resolveCodevalancheStudioComposerSendStop(input: {
  isSubmittingPrompt?: boolean
  pendingInitialStart?: boolean
  isRunningAgent: boolean
  recoveryContinuePending?: boolean
}): "idle" | "preparing" | "admitting" | "running" | "recovering" {
  if (input.recoveryContinuePending) return "recovering"
  if (input.isSubmittingPrompt) return input.pendingInitialStart ? "admitting" : "preparing"
  if (input.isRunningAgent) return "running"
  return input.pendingInitialStart ? "admitting" : "idle"
}

export function hasCurrentCodevalancheStudioNativePermission(input: {
  harnessId: string | null | undefined
  permission: unknown
  policyReady: boolean
}): boolean {
  // An admitted harness default can run before discovery. An explicit choice
  // that failed validation stays refused instead of becoming another mode.
  return !isCodevalancheNativePermissionHarnessId(input.harnessId)
    || normalizeCodevalancheNativePermission(input.permission, input.harnessId) !== null
}

export type CodevalancheStudioComposerSubmitGateInput = {
  /** The exact bytes that would be sent: the live textarea value, or state. */
  readonly promptText: string
  /** Archived/read-only conversation: readable, never writable. */
  readonly readOnlyReason: string | null
  readonly hasWorkspace: boolean
  /**
   * The selected model can ACTUALLY run — not merely "a model object exists".
   * See codevalancheStudioComposerModelReadiness.ts: a row with no exact
   * binding, or one whose harness this machine cannot execute, is not a
   * runnable selection and must be refused here rather than at the run route.
   */
  readonly hasRunnableModel: boolean
  /** A new run must carry the explicit profile required by its native harness. */
  readonly nativePermissionReady: boolean
  readonly isSubmittingPrompt: boolean
  readonly isRunningAgent: boolean
  readonly hasUploadingAttachments: boolean
  readonly hasReadyAttachment: boolean
  /** A composer-level refusal already on screen (references, and its kin). */
  readonly blockingNotice: string | null
}

export function canSubmitCodevalancheStudioComposerPrompt(
  input: CodevalancheStudioComposerSubmitGateInput,
): boolean {
  return !input.readOnlyReason
    && input.hasWorkspace
    && input.hasRunnableModel
    && input.nativePermissionReady
    && !input.isSubmittingPrompt
    && !input.isRunningAgent
    && !input.hasUploadingAttachments
    && !input.blockingNotice
    && (Boolean(input.promptText.trim()) || input.hasReadyAttachment)
}

/**
 * SOL-24n 0013: why Send cannot go now, in words the composer shows.
 *
 * A message to the Coordinator on 1.1.74.15 never left: the turn had ended,
 * the model list was reloading (a spinner beside the model picker), Send was
 * pressed and nothing happened. Send was greyed and Enter did nothing; the
 * composer hides its model reason while the list loads, so the screen gave no
 * word. With something to send and the rule above saying no, this names the
 * reason, so Send either sends, queues visibly, or says why not. Null when the
 * rule says yes, when there is nothing to send, and in the states that already
 * show themselves (a send in progress, a running turn, which has its own Send).
 */
export type CodevalancheStudioComposerSubmitBlock =
  | { readonly kind: "text"; readonly text: string; readonly wait?: true }
  | { readonly kind: "message"; readonly key: "studio.composer.submit.waitForUploads" | "studio.composer.submit.modelsLoading" | "studio.composer.submit.chooseModel"; readonly wait?: true }

export function explainCodevalancheStudioComposerSubmitBlock(input: CodevalancheStudioComposerSubmitGateInput & {
  /** The model list is still being read (the picker shows its spinner). */
  readonly modelsLoading: boolean
  /** The composer's own model or permission reason, already in words, if it has one. */
  readonly modelReason: string | null
  /**
   * SOL-24n 0015: the permission modes of the selected AI app are being read
   * again (the band "Reading the permission modes this AI app offers"), not
   * refused. Like a model list that is loading, this passes by itself.
   */
  readonly permissionChecking?: boolean
}): CodevalancheStudioComposerSubmitBlock | null {
  if (canSubmitCodevalancheStudioComposerPrompt(input)) return null
  if (!input.promptText.trim() && !input.hasReadyAttachment) return null
  if (input.isSubmittingPrompt || !input.hasWorkspace) return null
  // T02 (probe 1.1.85.2): a running turn has its own Send (steer or queue), but
  // that Send carries the permission profile too, and while the AI app's
  // permission modes (and the model list) are read again an explicit mode is not
  // current: the submit refused it and said nothing, the words left in the box.
  // That read passes by itself, so the Send is held and leaves on its own, as
  // between turns; only a wait that never ends says why. Nothing else is said
  // mid-turn (owner, 30 Oct 2026).
  // A file still uploading passes by itself too, in a turn and between turns: the
  // Send is held and leaves with the file. RETIRED HERE: Enter during a turn did
  // nothing and said nothing, and between turns it asked for a second press.
  const waitsForUpload = input.hasUploadingAttachments && !input.readOnlyReason && !input.blockingNotice
  if (waitsForUpload) return { kind: "message", key: "studio.composer.submit.waitForUploads", wait: true }
  if (input.isRunningAgent) {
    if (input.readOnlyReason || input.nativePermissionReady || !(input.permissionChecking || input.modelsLoading)) return null
    return input.modelReason ? { kind: "text", text: input.modelReason, wait: true } : { kind: "message", key: "studio.composer.submit.modelsLoading", wait: true }
  }
  if (input.readOnlyReason) return { kind: "text", text: input.readOnlyReason }
  if (input.blockingNotice) return { kind: "text", text: input.blockingNotice }
  // SOL-24n 0015: what passes by itself (`wait`) holds the Send, which then
  // leaves on its own once the composer can send (drum-14 on 1.1.74.17: one
  // message in five stayed in the box after the Coordinator's turn).
  if (input.modelsLoading) return { kind: "message", key: "studio.composer.submit.modelsLoading", wait: true }
  if (input.hasRunnableModel && !input.nativePermissionReady && input.permissionChecking) {
    return input.modelReason ? { kind: "text", text: input.modelReason, wait: true } : { kind: "message", key: "studio.composer.submit.modelsLoading", wait: true }
  }
  if (input.modelReason) return { kind: "text", text: input.modelReason }
  return { kind: "message", key: "studio.composer.submit.chooseModel" }
}

/** What the composer showed beside the words: who answers, how hard it thinks, what it may do. */
export type CodevalancheStudioComposerShownChoice = {
  readonly modelId?: string | null
  readonly choice?: CodevalancheRunModelChoice | null
  readonly effort?: string | null
  readonly permission?: unknown
  /** New task, or an empty conversation read to the end: no model of its own can still arrive. */
  readonly noModelOfItsOwn?: boolean
}

function shownBinding(choice: CodevalancheRunModelChoice): string {
  return JSON.stringify([choice.driverId, choice.modelId ?? null, choice.harnessId ?? null, choice.connectionId])
}

/**
 * Is what the composer shows now what it showed when Send was pressed? What
 * was still loading then (the account behind a model's name, its effort, the
 * permission mode) may appear; what was already on screen may not change. No
 * model on screen yet: New task, or an empty conversation without a model of
 * its own, takes the person's saved one (the default only when none was ever
 * saved); a conversation that may still get its own asks.
 */
export function isCodevalancheStudioComposerChoiceKept(
  shown: CodevalancheStudioComposerShownChoice,
  now: CodevalancheStudioComposerShownChoice,
): boolean {
  if (!shown.choice && !shown.modelId) return now.noModelOfItsOwn === true
  if (shown.choice ? !now.choice || shownBinding(shown.choice) !== shownBinding(now.choice)
    : shown.modelId !== now.modelId) return false
  return (!shown.effort || shown.effort === now.effort)
    && (!shown.permission || JSON.stringify(shown.permission) === JSON.stringify(now.permission))
}

/**
 * What a held Send (SOL-24n 0015) does now: leaves through the form submit,
 * is dropped (other words, another conversation, a file it lost), keeps waiting, or -- its
 * wait spent -- says why it cannot go. It never leaves for another agent than
 * the one on screen when it was pressed: a start showed one model, read the
 * list, and the words went to another agent and account (23 Dec 2026). Then
 * they stay in the box and the person chooses ("choose").
 */
export function planCodevalancheStudioComposerHeldSendRelease(input: {
  /** A file it was pressed with failed to upload, or was taken out: it never leaves without it. */
  readonly heldFileLost?: boolean
  readonly heldText: string
  readonly heldConversationId: string
  readonly conversationId: string
  readonly agentPrompt: string
  readonly canSubmitPrompt: boolean
  readonly isRunningAgent: boolean
  readonly isSubmittingPrompt: boolean
  readonly block: { readonly wait?: boolean } | null
  readonly heldForMs: number
  readonly holdLimitMs: number
  readonly choiceKept: boolean
}): "submit" | "drop" | "hold" | "explain" | "choose" {
  if (input.heldFileLost) return "drop"
  if (input.heldConversationId !== input.conversationId || input.agentPrompt.trim() !== input.heldText.trim()) return "drop"
  // Leaving while what it waits for still lasts would be refused again, and held
  // again on every render (T02: a turn's Send held during the permission read).
  if (input.block?.wait) return input.heldForMs < input.holdLimitMs ? "hold" : "explain"
  // A turn that started meanwhile takes it too: the same submit steers or queues it.
  if (input.canSubmitPrompt || (input.isRunningAgent && !input.isSubmittingPrompt)) return input.choiceKept ? "submit" : "choose"
  return input.heldForMs < input.holdLimitMs ? "hold" : "explain"
}
