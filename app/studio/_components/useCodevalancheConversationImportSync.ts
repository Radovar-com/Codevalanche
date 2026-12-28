"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { acceptsArchiveImport, archiveImport } from "../../../lib/generated/contracts/import-source/archive-import.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"

import {
  CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT,
  buildConversationImportProvenancePath,
  buildConversationImportSyncOutcomeMessage,
  buildConversationImportSyncRequestBody,
  readConversationImportProvenanceReceipt,
  readConversationImportSyncReceipt,
  resolveConversationImportSyncFailureMessage,
  type ConversationImportProvenanceView,
  type ImportedConversationUpdate,
} from "./codevalancheConversationImportSyncModel.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudioDisplayMessage, useCodevalancheStudioLocalization, type CodevalancheStudioDisplayMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export interface CodevalancheConversationImportSyncController {
  /**
   * Null until the read for this conversation resolves, and null forever for a
   * conversation Codevalanche did not import. Callers render no import affordance
   * while it is null, which is what keeps the pending state flicker-free.
   */
  provenance: ConversationImportProvenanceView | null
  /** Scoped to the import action alone; it must never gate the other menu items. */
  isSyncing: boolean
  /** Inline outcome/error text for the caller's own paragraph. */
  message: string | null
  /** Idempotent per conversation: safe to call on every menu open. */
  load: () => void
  /** Resolves with the result so the caller can refresh or navigate; never throws. */
  sync: () => Promise<ImportedConversationUpdate | null>
}

function buildConversationKey(workspaceId: string, conversationId: string): string {
  return [workspaceId, conversationId].join("::")
}

/**
 * Provenance and force sync for ONE conversation.
 *
 * The sidebar renders hundreds of option menus, so the read is lazy by default:
 * nothing is fetched until `load()` is called (the menu opened), and the answer
 * is kept for as long as the conversation id does not change.
 *
 * Every failure is swallowed into state, because this surface may never take a
 * menu down with it. A provenance read that fails leaves `provenance` null,
 * which renders no import affordance at all: a failed read is not evidence that
 * a conversation was imported. Only the sync the user asked for reports its own
 * failure inline.
 */
export function useCodevalancheConversationImportSync(input: {
  workspaceId: string
  conversationId: string
  /**
   * Let the server peek at the source app so the caller can show how many
   * upstream turns are not here yet. Costs one file read, so only a surface
   * that renders the count opts in.
   */
  checkUpstream?: boolean
}): CodevalancheConversationImportSyncController {
  const { workspaceId, conversationId, checkUpstream = false } = input
  const { translator } = useCodevalancheStudioLocalization()
  const [provenance, setProvenance] = useState<ConversationImportProvenanceView | null>(null)
  const [isSyncing, setIsSyncing] = useState(false)
  const [message, setMessage] = useState<CodevalancheStudioDisplayMessage | null>(null)
  // Keyed by conversation so a stale in-flight response can never answer for
  // the conversation that replaced it, and so re-opening a menu does not refetch.
  const requestedKeyRef = useRef<string | null>(null)
  const activeKeyRef = useRef<string>("")
  const visitRef = useRef<{ controller: AbortController; syncing: boolean } | null>(null)
  const key = buildConversationKey(workspaceId, conversationId)
  activeKeyRef.current = key

  useEffect(() => {
    const visit = { controller: new AbortController(), syncing: false }
    visitRef.current = visit
    requestedKeyRef.current = null
    setProvenance(null)
    setIsSyncing(false)
    setMessage(null)
    return () => {
      if (visitRef.current === visit) visitRef.current = null
      visit.controller.abort()
    }
  }, [key])

  const load = useCallback(() => {
    const visit = visitRef.current
    if (!workspaceId || !conversationId || !visit) return
    const requestKey = buildConversationKey(workspaceId, conversationId)
    if (requestedKeyRef.current === requestKey) return
    requestedKeyRef.current = requestKey
    void (async () => {
      const response = await studioRequest(
        buildConversationImportProvenancePath({ workspaceId, conversationId, checkUpstream }),
        { cache: "no-store", signal: visit.controller.signal, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS },
      )
      if (activeKeyRef.current !== requestKey || visitRef.current !== visit) return
      // Cache a valid absence, but let the next menu opening retry a failed read.
      if (!response.ok || !acceptsArchiveImport("ImportConversation", response)) {
        requestedKeyRef.current = null
        return
      }
      const value = readConversationImportProvenanceReceipt(response.body, workspaceId, conversationId)
      if (value === undefined) {
        requestedKeyRef.current = null
        return
      }
      setProvenance(value)
    })()
  }, [workspaceId, conversationId, checkUpstream])

  const sync = useCallback(async (): Promise<ImportedConversationUpdate | null> => {
    const visit = visitRef.current
    if (!workspaceId || !conversationId || !visit || visit.syncing) return null
    const requestKey = buildConversationKey(workspaceId, conversationId)
    const sourceLabel = provenance?.sourceLabel ?? ""
    visit.syncing = true
    setIsSyncing(true)
    setMessage(null)
    try {
      const response = await studioRequest(CODEVALANCHE_CONVERSATION_IMPORT_SYNC_ENDPOINT, {
        method: archiveImport.ImportSync.method,
        timeoutMs: CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS,
        json: buildConversationImportSyncRequestBody({ workspaceId, conversationId }),
      })
      if (activeKeyRef.current !== requestKey || visitRef.current !== visit) return null
      if (!response.ok) {
        setMessage(response.failure === "timeout"
          ? createCodevalancheStudioMessage("studio.failure.appBusy")
          : resolveConversationImportSyncFailureMessage(response.body))
        return null
      }
      const result = acceptsArchiveImport("ImportSync", response)
        ? readConversationImportSyncReceipt(response.body, conversationId) : null
      if (!result) {
        setMessage(resolveConversationImportSyncFailureMessage(response.body))
        return null
      }
      setMessage(buildConversationImportSyncOutcomeMessage(result, sourceLabel))
      return result
    } catch {
      if (activeKeyRef.current === requestKey && visitRef.current === visit) setMessage(resolveConversationImportSyncFailureMessage(null))
      return null
    } finally {
      visit.syncing = false
      if (activeKeyRef.current === requestKey && visitRef.current === visit) setIsSyncing(false)
    }
  }, [workspaceId, conversationId, provenance])

  return { provenance, isSyncing, message: message === null ? null : translateCodevalancheStudioDisplayMessage(message, translator), load, sync }
}
