"use client"

import { useEffect, useMemo, useState } from "react"

import type { CodevalancheSessionAutosaveContent } from "@/lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import type { CodevalancheRecoveryDisposition } from "@/lib/codevalanche/recovery/interruptedRunReport.ts"
import { resolveCodevalancheSessionRunPointer } from "@/lib/codevalanche/recovery/sessionRunPointerCarry.ts"
import type { CodevalancheSessionRunPointer } from "@/lib/codevalanche/recovery/sessionSnapshotContract.ts"
import { CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT, readStoredDesktopAgentRunId } from "./codevalancheDesktopAgentRunStorage.ts"
import {
  CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT,
  readStoredComposerDraftState,
  type StudioComposerDraftStorageSubject,
} from "./studioComposerDraftStorage.ts"

/**
 * Bridges the composer's existing localStorage draft into the durable session
 * snapshot, without touching the composer.
 *
 * The composer already persists on every meaningful edit and already announces
 * it on `CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT`. Subscribing to that is
 * strictly better than reaching into the composer's state: no second source of
 * truth for what the user typed, no risk of the two disagreeing, and no edit to
 * a file another lane is actively changing.
 *
 * localStorage remains the composer's own fast path. The durable snapshot is
 * the copy that survives a profile that fails to load, a corrupted browser
 * store, or a crash on a machine where localStorage never flushed.
 */
export function useCodevalancheSessionSnapshotSource(input: {
  subject: StudioComposerDraftStorageSubject
  workspaceId: string | null
  workspaceLabel: string | null
  workspaceRoot: string | null
  conversationId: string | null
  /**
   * The identity every run-id writer keys on (AgentChatContainer's
   * `modelAuthorityIdentity`). Required: with any other value the read below
   * misses the stored run and the snapshot records no run at all.
   */
  modelAuthorityIdentity: string
  /** The run pointer the durable record held when this window started. */
  recoveredRun?: CodevalancheSessionRunPointer | null
  /** From the replayed log. Null until the report arrives. */
  recoveryDisposition?: CodevalancheRecoveryDisposition | null
}): CodevalancheSessionAutosaveContent | null {
  const {
    subject,
    workspaceId,
    workspaceLabel,
    workspaceRoot,
    conversationId,
    modelAuthorityIdentity,
    recoveredRun = null,
    recoveryDisposition = null,
  } = input
  const [storageRevision, setStorageRevision] = useState(0)

  // Recovery can enable autosave in this render. Its first write must see the
  // same recovered run, rather than the content collected by a prior effect.
  const content = useMemo<CodevalancheSessionAutosaveContent | null>(() => {
    if (typeof window === "undefined" || !workspaceId || !conversationId) {
      return null
    }
    const stored = readStoredComposerDraftState(subject, workspaceId, conversationId, "")
    const runId = workspaceRoot
      ? readStoredDesktopAgentRunId(workspaceId, conversationId, workspaceRoot, modelAuthorityIdentity)
      : null

    return {
      project: {
        workspaceId,
        workspaceRoot: workspaceRoot ?? "",
        label: workspaceLabel ?? workspaceId,
      },
      conversationId,
      draft: stored
        ? {
            draftId: stored.id,
            body: stored.body,
            updatedAt: stored.updatedAt,
            modelId: stored.modelId,
            mode: stored.mode,
            // Identities only: the bytes stay in the attachment store, so an
            // autosave never grows with the size of what was attached. An
            // attachment still uploading has no id yet and is dropped rather
            // than recorded as a null the restore would have to interpret.
            attachmentIds: stored.attachments.flatMap((attachment) => (attachment.id ? [attachment.id] : [])),
            references: stored.references ?? [],
          }
        : null,
      // An unsettled run stays addressable even when nothing local points at
      // it any more. Without this, the first autosave after a crash drops the
      // pointer and the next relaunch shows a clean session over a run that
      // never finished.
      run: resolveCodevalancheSessionRunPointer({
        localRun: runId
          ? {
              runId,
              // Display only. Recovery derives the real status by replaying the
              // durable run log; this field never decides anything.
              observedStatus: "unknown",
              correlationId: null,
              workspaceRoot: workspaceRoot ?? "",
            }
          : null,
        recoveredRun,
        recoveryDisposition,
      }),
    }
  }, [
    conversationId,
    modelAuthorityIdentity,
    recoveredRun,
    recoveryDisposition,
    subject,
    storageRevision,
    workspaceId,
    workspaceLabel,
    workspaceRoot,
  ])

  useEffect(() => {
    if (typeof window === "undefined") return
    const onPersisted = () => setStorageRevision((revision) => revision + 1)
    window.addEventListener(CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT, onPersisted)
    // A run that starts or settles after the last draft write.
    window.addEventListener(CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT, onPersisted)
    // `storage` covers the case of another window in the same profile editing
    // the same conversation; the snapshot store then reports the conflict.
    window.addEventListener("storage", onPersisted)
    // Include a child effect's write between our render and subscription.
    onPersisted()
    return () => {
      window.removeEventListener(CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT, onPersisted)
      window.removeEventListener(CODEVALANCHE_DESKTOP_AGENT_RUN_STORED_EVENT, onPersisted)
      window.removeEventListener("storage", onPersisted)
    }
  }, [])

  return content
}
