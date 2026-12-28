"use client"

/**
 * The first thing a new user types, carried into the composer that will run it.
 *
 * WHAT WAS WRONG. The start screen validated the prompt, TRIMMED it, and then
 * pushed it as `&initialPrompt=` on the `/studio` URL. Nothing on `/studio`
 * ever read that parameter, so the very first sentence a person wrote was
 * silently discarded and they landed in an empty composer. The trim was a
 * second, quieter loss: leading indentation and a trailing newline are part of
 * a pasted stack trace or a code block, and a prompt is user text, not a form
 * field.
 *
 * WHY THE DRAFT STORE. The composer already restores its body from the durable
 * composer draft on mount (`readStoredComposerDraftState` →
 * `chat/setPrompt`). Seeding that draft is therefore not a new channel: it is
 * the channel the composer already listens on, so the text survives the
 * navigation, a reload, and even a crash between the two.
 *
 * WHY NOT THE URL. A prompt in a query string is copied into history, into any
 * error report that quotes the URL, and into whatever the shell logs about
 * navigation. Whole paragraphs of a user's private text do not belong in a
 * location bar. This module is the reason the URL now carries only ids.
 *
 * RAW BYTES. The body written here is the string the user typed, byte for
 * byte. Only the decision "is this worth sending at all" looks at a trimmed
 * copy; nothing stores one.
 *
 * VERIFIED, NOT ASSUMED. `writeStoredComposerDraftState` is deliberately
 * best-effort and swallows storage failures, so a caller that only wrote would
 * navigate away from text that was never saved. This function reads the draft
 * back through the same public reader the composer uses and compares the body
 * exactly, so "seeded" means the composer will actually find it.
 */

import {
  armCodevalancheStudioComposerSendOnOpen, CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY,
  isSameCodevalancheStudioFirstRunModelBinding, pendingCodevalancheStudioComposerSendOnOpen,
  type CodevalancheStudioFirstRunModelBinding,
} from "./codevalancheStudioComposerFirstRun.ts"
import { buildStudioChatAttachmentBatchId } from "./containers/studioChatAttachmentModel.ts"
import {
  buildStudioChatComposerDraft,
  patchStudioChatComposerDraft,
  readStoredComposerDraftState,
  writeStoredComposerDraftState,
  type StudioComposerDraftStorageSubject,
} from "./containers/studioComposerDraftStorage.ts"

export type CodevalancheStudioFirstRunPromptSeedResult =
  | { ok: true }
  | { ok: false; reason: "empty_prompt" | "not_persisted" }

export function seedCodevalancheStudioFirstRunComposerDraft(input: {
  subject: StudioComposerDraftStorageSubject
  workspaceId: string
  conversationId: string
  /** The user's text, exactly as typed. Never trimmed on the way in. */
  prompt: string
  /**
   * The person already pressed Send (start screen) or "Start this task"
   * (setup guide): the composer sends this exact text once, as soon as its
   * own gate opens, instead of waiting for a second press (R3 F7). See
   * `codevalancheStudioComposerFirstRun.ts`.
   */
  sendOnOpen?: boolean
  /** Quick Ask can reach New task while its composer is off screen. */
  quickAsk?: boolean
  modelBinding?: CodevalancheStudioFirstRunModelBinding
}): CodevalancheStudioFirstRunPromptSeedResult {
  // A prompt of nothing but whitespace is not a request; that is the ONLY
  // question a trimmed copy is asked, and the copy is discarded here.
  if (input.prompt.trim().length === 0) return { ok: false, reason: "empty_prompt" }

  const waiting = input.modelBinding || input.quickAsk
    ? readStoredComposerDraftState(input.subject, input.workspaceId, input.conversationId, "") : null
  // A submitted message keeps its own identity. The setup guide cannot replace an unsent draft either.
  if (waiting?.pendingAdmissionKey) return { ok: false, reason: "not_persisted" }
  const existing = waiting && (waiting.body.length || waiting.attachments.length || waiting.references?.length)
    ? waiting : null
  if (existing && input.modelBinding) return { ok: false, reason: "not_persisted" }
  const body = existing?.body ? `${existing.body}\n\n${input.prompt}` : input.prompt
  if (existing) {
    // An older request may have the same words but did not include these files.
    const storage = readSessionStorage()
    const pending = storage && pendingCodevalancheStudioComposerSendOnOpen(storage, CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY)
    if (pending?.token.workspaceId === input.workspaceId && pending.token.conversationId === input.conversationId) pending.consume()
  }

  writeStoredComposerDraftState(
    input.subject,
    input.workspaceId,
    input.conversationId,
    existing ? patchStudioChatComposerDraft({
      draft: existing, patch: { body, contentIntent: globalThis.crypto.randomUUID() },
    }) : buildStudioChatComposerDraft({
      body,
      attachments: [],
      attachmentBatchId: buildStudioChatAttachmentBatchId(),
      // A workspace created seconds ago has no revision the start screen can
      // name. An explicit empty token means "unknown" to the restore path,
      // which is the truth and does not fake a revision the draft never saw.
      workspaceRevision: "",
      modelId: input.modelBinding?.modelId ?? "",
      ...(input.modelBinding ? { modelChoice: input.modelBinding.modelChoice } : {}),
      reasoningEffort: null,
      mode: "chat",
    }),
  )

  const restored = readStoredComposerDraftState(
    input.subject,
    input.workspaceId,
    input.conversationId,
    "",
  )
  if (!restored || restored.body !== body) return { ok: false, reason: "not_persisted" }
  if (input.modelBinding && (!restored.modelChoice || !isSameCodevalancheStudioFirstRunModelBinding({ modelId: input.modelBinding.modelId, modelChoice: input.modelBinding.modelChoice }, {
    modelId: restored.modelId, modelChoice: restored.modelChoice,
  }))) return { ok: false, reason: "not_persisted" }
  if (input.sendOnOpen && !existing) {
    armCodevalancheStudioComposerSendOnOpen({
      storage: readSessionStorage(),
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      prompt: input.prompt,
      nowMs: Date.now(),
      ...(input.modelBinding ? { modelBinding: input.modelBinding } : {}),
    })
  }
  return { ok: true }
}

function readSessionStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage ?? null
  } catch {
    return null
  }
}
