import { uploadWorkspaceAttachment } from "../../../../lib/agent/codevalancheWorkspaceAttachments.ts"
import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()
/**
 * Owns pending chat attachment lifecycle for Codevalanche Studio chat: add/
 * validate incoming files, optimistic upload of composer attachments,
 * transient uploads for preview-evidence prompts, removal, and the
 * attachment feedback message.
 *
 * Attachment rules (MIME, size, preparation) live in
 * studioChatAttachmentModel; this hook owns state and the upload calls.
 */

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { useRef, useState } from "react"
import type { Dispatch } from "react"

import {
  STUDIO_CHAT_ATTACHMENT_MAX_COUNT,
  STUDIO_CHAT_IMAGE_MIME_TYPES,
  buildStoredChatAttachmentPreviewUrl,
  isOversizedNonImageStudioChatAttachment,
  prepareStudioChatAttachment,
  resolveStudioChatAttachmentCapabilityNotice,
  resolveStudioChatAttachmentMimeType,
  type StudioChatAttachmentCapabilityNoticeCode,
} from "./studioChatAttachmentModel.ts"
import { localizeStudioChatAttachmentError, resolveStudioChatAttachmentRejectionMessage } from "./studioChatAttachmentRejection.ts"
import { isStudioContainerError, STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"
import type {
  StudioAction,
  StudioChatPendingAttachment,
} from "@/app/studio/_state/studioReducer"

export type StudioChatAttachmentInputs = {
  pendingChatAttachments: StudioChatPendingAttachment[]
  attachmentBatchId: string
  /**
   * The model this composer would run. Read at attach time so a runtime that
   * cannot see an image is disclosed BEFORE the turn, instead of the user
   * discovering it in the answer.
   */
  selectedModelId?: string | null
  /** The selected model reads images (a local model with its vision adapter). */
  selectedModelSeesImages?: boolean
}

export type StudioChatAttachmentAddOptions = {
  /** The editor holds the original chip until a new image has been accepted. */
  replaceImage?: { localId: string; id: string; current(): boolean; complete(ok: boolean): void }
  /** Called for every file that never becomes a ready attachment, with the visible reason, and where its text goes if its box moved. */
  onRejected?: (file: File, message: string, recoverText?: (text: string) => string) => void
  /** Remove a failed optimistic chip instead of stranding it (the caller recovers the content). */
  removeFailedUpload?: boolean
  /** Exact counts for the single generated text file from an intercepted paste/drop. */
  largePaste?: import("../codevalancheStudioComposerPasteModel.ts").StudioComposerPasteCounts
}

function newLocalAttachmentId() {
  return `local_${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
}

export function useStudioChatAttachments(input: {
  conversationKey: string
  workspaceId: string
  hasWorkspace: boolean
  getAttachmentInputs: () => StudioChatAttachmentInputs
  dispatch: Dispatch<StudioAction>
  setError: (message: string | null) => void
  updateActiveComposerDraftAttachments: (
    update: (attachments: StudioChatPendingAttachment[]) => StudioChatPendingAttachment[],
    expectedBatchId?: string,
    removed?: { batchId: string; id: string },
  ) => readonly string[] | void
}) {
  const [feedbackByConversation, setFeedbackByConversation] = useState<Record<string, string | null>>({})
  const [capabilityNoticeByConversation, setCapabilityNoticeByConversation] =
    useState<Record<string, StudioChatAttachmentCapabilityNoticeCode | null>>({})
  const removedInBatchRef = useRef<Map<string, {
    batchId: string
    attachmentIds: Set<string>
    localIds: Set<string>
  }>>(new Map())
  // A file whose message box moved to another conversation while it was uploading belongs there from then on.
  type Home = Pick<typeof input, "conversationKey" | "dispatch" | "setError" | "updateActiveComposerDraftAttachments"> & { recoverText?: (text: string) => string }
  const homesRef = useRef(new Map<string, Home>())
  const homeOf = (localId: string): Home => homesRef.current.get(localId) ?? input
  function adoptChatAttachments(localIds: readonly string[], recoverText: (text: string) => string) {
    for (const localId of localIds) homesRef.current.set(localId, { ...input, recoverText })
  }
  const attachmentFeedback = feedbackByConversation[input.conversationKey] ?? null
  const attachmentCapabilityNotice = capabilityNoticeByConversation[input.conversationKey] ?? null
  function removedInBatch(batchId: string) {
    let current = removedInBatchRef.current.get(input.conversationKey)
    if (current?.batchId !== batchId) {
      current = { batchId, attachmentIds: new Set(), localIds: new Set() }
      removedInBatchRef.current.set(input.conversationKey, current)
    }
    return current
  }
  function setAttachmentFeedback(message: string | null, conversationKey = input.conversationKey) {
    setFeedbackByConversation((current) => ({ ...current, [conversationKey]: message }))
  }
  function setAttachmentCapabilityNotice(notice: StudioChatAttachmentCapabilityNoticeCode | null) {
    setCapabilityNoticeByConversation((current) => ({ ...current, [input.conversationKey]: notice }))
  }

  async function handleAddChatAttachmentFiles(
    files: File[] | FileList,
    options?: StudioChatAttachmentAddOptions,
  ) {
    const { pendingChatAttachments, selectedModelId, selectedModelSeesImages } = input.getAttachmentInputs()
    if (!input.hasWorkspace) {
      input.setError(studioT("studio.files.projectFirst"))
      rejectAllChatAttachmentFiles(files, "Create or select a project first.", options)
      return
    }
    // RETIRED HERE (owner, 7 Oct 2026): the refusal while a run is going. A
    // file added now belongs to the message sent next -- queued with it, or
    // run with it once this turn ends -- exactly as when nothing is running.

    if (options?.replaceImage) {
      const replacement = options.replaceImage
      const original = pendingChatAttachments.find(item => item.localId === replacement.localId && item.id === replacement.id)
      const file = files[0]
      if (!original || original.status !== "ready" || original.kind !== "image" || !file || file.type !== "image/png"
        || files.length !== 1 || !replacement.current() || original.batchId !== input.getAttachmentInputs().attachmentBatchId) {
        replacement.complete(false)
        return
      }
      try {
        const batch = original.batchId
        const removals = removedInBatch(batch)
        const copy = await uploadTransientChatAttachmentFile(file, batch, [...removals.attachmentIds, replacement.id])
        if (!replacement.current() || copy.batchId !== batch || copy.kind !== "image" || copy.id === replacement.id
          || removals.attachmentIds.has(replacement.id)) {
          if (copy.previewUrl) URL.revokeObjectURL(copy.previewUrl)
          if (copy.id !== replacement.id && copy.batchId === batch) removals.attachmentIds.add(copy.id)
          replacement.complete(false)
          return
        }
        const updated = { ...copy, localId: original.localId }
        removals.attachmentIds.add(replacement.id)
        input.updateActiveComposerDraftAttachments(items => items.map(item =>
          item.localId === original.localId && item.id === original.id ? updated : item), batch, { batchId: batch, id: replacement.id })
        input.dispatch({ type: "chat/updatePendingAttachment", localId: original.localId, patch: updated })
        if (original.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(original.previewUrl)
        replacement.complete(true)
      } catch {
        replacement.complete(false)
      }
      return
    }

    const incomingFiles = Array.from(files)
    const unsupportedFiles = incomingFiles.filter((file) => resolveStudioChatAttachmentMimeType(file) === null)
    const supportedFiles = incomingFiles.filter((file) => resolveStudioChatAttachmentMimeType(file) !== null)
    const oversizedFiles = supportedFiles.filter((file) => isOversizedNonImageStudioChatAttachment(file))
    const candidates = supportedFiles.filter((file) => !isOversizedNonImageStudioChatAttachment(file))
    if (candidates.length === 0) {
      const message = resolveStudioChatAttachmentRejectionMessage({
        unsupportedFiles,
        oversizedFiles,
        tooMany: false,
      })
      setAttachmentFeedback(message)
      rejectAllChatAttachmentFiles(incomingFiles, message || "Attachment was rejected.", options)
      return
    }

    const availableSlots = STUDIO_CHAT_ATTACHMENT_MAX_COUNT - pendingChatAttachments.length
    if (availableSlots <= 0) {
      const message = studioT("studio.attachment.tooMany", { count: STUDIO_CHAT_ATTACHMENT_MAX_COUNT })
      setAttachmentFeedback(message)
      rejectAllChatAttachmentFiles(incomingFiles, message, options)
      return
    }

    const selectedFiles = candidates.slice(0, availableSlots)
    setAttachmentFeedback(resolveStudioChatAttachmentRejectionMessage({
      unsupportedFiles,
      oversizedFiles,
      tooMany: selectedFiles.length < candidates.length,
    }))
    for (const file of incomingFiles) {
      if (!selectedFiles.includes(file)) {
        options?.onRejected?.(file, "Attachment was rejected before upload.")
      }
    }

    // Typed, localizable, and raised for the files that were ACCEPTED: an
    // image on a text-only local runtime is delivered and announced, but its
    // pixels are not readable, and the user has to know that before the run.
    setAttachmentCapabilityNotice(resolveStudioChatAttachmentCapabilityNotice({
      selectedModelId,
      selectedModelSeesImages,
      addedKinds: selectedFiles.flatMap((file) => {
        const mimeType = resolveStudioChatAttachmentMimeType(file)
        return mimeType ? [STUDIO_CHAT_IMAGE_MIME_TYPES.has(mimeType) ? "image" as const : "document" as const] : []
      }),
    }))

    // 1.1.70 Astra #6: the chip exists (as uploading) from the moment the file
    // is picked, before it is read, so a send right after waits for it instead
    // of leaving without it and the file landing in the next message.
    const { attachmentBatchId } = input.getAttachmentInputs()
    const placeholders = selectedFiles.map((file) => {
      const mimeType = resolveStudioChatAttachmentMimeType(file) ?? file.type
      const attachment: StudioChatPendingAttachment = {
        localId: newLocalAttachmentId(),
        id: null,
        batchId: attachmentBatchId,
        fileName: file.name || "attachment",
        mimeType,
        sizeBytes: file.size,
        kind: STUDIO_CHAT_IMAGE_MIME_TYPES.has(mimeType) ? "image" : "document",
        previewUrl: null,
        previewText: null,
        status: "uploading",
        error: null,
        largePaste: options?.largePaste,
      }
      input.dispatch({ type: "chat/addPendingAttachment", attachment })
      input.updateActiveComposerDraftAttachments((attachments) => [...attachments, attachment])
      return attachment
    })
    const preparedFiles = await Promise.all(selectedFiles.map(async (file, index) => {
      try {
        return {
          file,
          placeholder: placeholders[index]!,
          prepared: await prepareStudioChatAttachment(file),
          error: null,
        }
      } catch (error) {
        return { file, placeholder: placeholders[index]!, prepared: null, error }
      }
    }))
    const uploads: Promise<void>[] = []
    for (const preparedFile of preparedFiles) {
      if (!preparedFile.prepared) {
        const message = isStudioContainerError(preparedFile.error)
          ? localizeStudioChatAttachmentError(preparedFile.error.code)
          : preparedFile.error instanceof Error
            ? localizeStudioChatAttachmentError(preparedFile.error.message)
            : studioT("studio.attachment.prepareFailed")
        const { localId } = preparedFile.placeholder
        const home = homeOf(localId)
        home.dispatch({ type: "chat/removePendingAttachment", localId })
        home.updateActiveComposerDraftAttachments((attachments) =>
          attachments.filter((attachment) => attachment.localId !== localId),
        )
        setAttachmentFeedback(message, home.conversationKey)
        options?.onRejected?.(preparedFile.file, message, home.recoverText)
        continue
      }
      uploads.push(uploadPreparedChatAttachmentFile(
        preparedFile.file,
        preparedFile.prepared,
        preparedFile.placeholder,
        options,
      ))
    }
    await Promise.all(uploads)
  }

  function rejectAllChatAttachmentFiles(
    files: File[] | FileList,
    message: string,
    options?: StudioChatAttachmentAddOptions,
  ) {
    if (!options?.onRejected) return
    for (const file of Array.from(files)) {
      options.onRejected(file, message)
    }
  }

  async function uploadPreparedChatAttachmentFile(
    file: File,
    prepared: Awaited<ReturnType<typeof prepareStudioChatAttachment>>,
    placeholder?: StudioChatPendingAttachment,
    options?: StudioChatAttachmentAddOptions,
  ) {
    const attachmentBatchId = placeholder?.batchId ?? input.getAttachmentInputs().attachmentBatchId
    const localId = placeholder?.localId ?? `local_${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2)}`}`

    const optimisticAttachment: StudioChatPendingAttachment = {
      localId,
      id: null,
      batchId: attachmentBatchId,
      fileName: prepared.fileName,
      mimeType: prepared.mimeType,
      sizeBytes: prepared.sizeBytes,
      kind: prepared.kind,
      // A document frame may only navigate to the same-origin attachment route
      // after the upload has produced an authorized attachment ID.
      previewUrl: prepared.kind === "document" ? null : prepared.previewUrl,
      previewText: prepared.previewText,
      status: "uploading",
      error: null,
      largePaste: options?.largePaste,
    }
    // The chip picked earlier gets what reading the file produced; one
    // removed meanwhile stays removed (the ack below sees it).
    let removedBefore: readonly string[] | void
    if (placeholder) {
      homeOf(localId).dispatch({ type: "chat/updatePendingAttachment", localId, patch: optimisticAttachment })
      removedBefore = homeOf(localId).updateActiveComposerDraftAttachments((attachments) =>
        attachments.map((attachment) => attachment.localId === localId ? optimisticAttachment : attachment),
      )
    } else {
      input.dispatch({ type: "chat/addPendingAttachment", attachment: optimisticAttachment })
      removedBefore = input.updateActiveComposerDraftAttachments((attachments) => [...attachments, optimisticAttachment])
    }

    try {
      const payload = await uploadWorkspaceAttachment(requestRouteWithin, input.workspaceId, attachmentBatchId, prepared,
        [...new Set([...removedBefore ?? [], ...removedInBatch(attachmentBatchId).attachmentIds])])
      if (!payload.ok) {
        throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.attachmentUploadFailed, localizeStudioChatAttachmentError(payload.error || studioT("studio.attachment.uploadFailed"), payload.errorInfo, payload.code))
      }
      const home = homeOf(localId)
      const removals = removedInBatchRef.current.get(home.conversationKey)
      const removedBeforeAck = removals?.batchId === attachmentBatchId && removals.localIds.delete(localId)
      if (removedBeforeAck) {
        removals.attachmentIds.add(payload.attachment.id)
        home.updateActiveComposerDraftAttachments((attachments) => attachments, attachmentBatchId, { batchId: attachmentBatchId, id: payload.attachment.id })
      }
      const readyPreviewUrl = prepared.kind === "document" && prepared.previewUrl
        ? buildStoredChatAttachmentPreviewUrl(input.workspaceId, payload.attachment.id)
        : prepared.previewUrl

      home.dispatch({
        type: "chat/updatePendingAttachment",
        localId,
        patch: {
          id: payload.attachment.id,
          batchId: payload.attachment.batchId,
          fileName: payload.attachment.fileName,
          mimeType: payload.attachment.mimeType,
          sizeBytes: payload.attachment.sizeBytes,
          kind: payload.attachment.kind,
          previewUrl: readyPreviewUrl,
          previewText: prepared.previewText,
          status: "ready",
          error: null,
        },
      })
      if (!removedBeforeAck) {
        const readyAttachment: StudioChatPendingAttachment = {
          ...optimisticAttachment,
          id: payload.attachment.id,
          batchId: payload.attachment.batchId,
          fileName: payload.attachment.fileName,
          mimeType: payload.attachment.mimeType,
          sizeBytes: payload.attachment.sizeBytes,
          kind: payload.attachment.kind,
          previewUrl: readyPreviewUrl,
          previewText: prepared.previewText,
          status: "ready",
          error: null,
        }
        home.updateActiveComposerDraftAttachments((attachments) => {
          if (attachments.some((attachment) => attachment.localId === localId)) {
            return attachments.map((attachment) => attachment.localId === localId ? readyAttachment : attachment)
          }
          if (attachments.some((attachment) => attachment.id === readyAttachment.id)) return attachments
          return [...attachments, readyAttachment]
        }, attachmentBatchId)
      }
      if (prepared.previewUrl && readyPreviewUrl !== prepared.previewUrl) {
        URL.revokeObjectURL(prepared.previewUrl)
      }
    } catch (uploadError) {
      const home = homeOf(localId)
      const message = uploadError instanceof Error ? localizeStudioChatAttachmentError(uploadError.message) : studioT("studio.attachment.uploadFailed")
      if (prepared.kind === "document" && prepared.previewUrl) {
        URL.revokeObjectURL(prepared.previewUrl)
      }
      if (options?.removeFailedUpload) {
        // The caller recovers the source content (e.g. a large paste returns
        // to the composer), so a stranded error chip would duplicate it.
        if (optimisticAttachment.previewUrl) {
          URL.revokeObjectURL(optimisticAttachment.previewUrl)
        }
        home.dispatch({ type: "chat/removePendingAttachment", localId })
        home.updateActiveComposerDraftAttachments((attachments) =>
          attachments.filter((attachment) => attachment.localId !== localId),
        )
      } else {
        home.dispatch({
          type: "chat/updatePendingAttachment",
          localId,
          patch: {
            status: "error",
            error: message,
          },
        })
        home.updateActiveComposerDraftAttachments((attachments) =>
          attachments.map((attachment) =>
            attachment.localId === localId
              ? { ...attachment, status: "error", error: message }
              : attachment,
          ),
        )
      }
      // A retained photo owns its failure in the draft. Removing it also clears the notice.
      if (options?.removeFailedUpload || prepared.kind !== "image") home.setError(message)
      options?.onRejected?.(file, message, home.recoverText)
    } finally {
      homesRef.current.delete(localId)
    }
  }

  async function uploadTransientChatAttachmentFile(file: File, batchId: string, removedAttachmentIds?: string[]) {
    const localId = `local_${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
    const prepared = await prepareStudioChatAttachment(file)

    try {
      const payload = await uploadWorkspaceAttachment(requestRouteWithin, input.workspaceId, batchId, prepared, removedAttachmentIds)
      if (!payload.ok) {
        throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.attachmentUploadFailed, localizeStudioChatAttachmentError(payload.error || studioT("studio.attachment.uploadFailed"), payload.errorInfo, payload.code))
      }

      return {
        localId,
        id: payload.attachment.id,
        batchId: payload.attachment.batchId,
        fileName: payload.attachment.fileName,
        mimeType: payload.attachment.mimeType,
        sizeBytes: payload.attachment.sizeBytes,
        kind: payload.attachment.kind,
        previewUrl: prepared.previewUrl,
        previewText: prepared.previewText,
        status: "ready",
        error: null,
      } satisfies StudioChatPendingAttachment
    } catch (uploadError) {
      if (prepared.previewUrl) {
        URL.revokeObjectURL(prepared.previewUrl)
      }
      throw uploadError
    }
  }

  function handleRemoveChatAttachment(localId: string) {
    const { attachmentBatchId, pendingChatAttachments } = input.getAttachmentInputs()
    const removed = pendingChatAttachments.find((attachment) => attachment.localId === localId)
    if (removed?.batchId === attachmentBatchId) {
      const removals = removedInBatch(attachmentBatchId)
      if (removed.id) removals.attachmentIds.add(removed.id)
      else removals.localIds.add(localId)
    }
    if (removed?.previewUrl) {
      URL.revokeObjectURL(removed.previewUrl)
    }
    input.dispatch({ type: "chat/removePendingAttachment", localId })
    input.updateActiveComposerDraftAttachments(
      (attachments) => attachments.filter((attachment) => attachment.localId !== localId),
      undefined,
      removed?.id && removed.batchId ? { batchId: removed.batchId, id: removed.id } : undefined,
    )
  }

  return {
    attachmentFeedback,
    setAttachmentFeedback,
    attachmentCapabilityNotice,
    setAttachmentCapabilityNotice,
    handleAddChatAttachmentFiles,
    uploadTransientChatAttachmentFile,
    handleRemoveChatAttachment,
    adoptChatAttachments,
  }
}
