import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  isCodevalancheHarnessSlashText,
  prepareCodevalancheDesktopHarnessCommandInvocation,
  type CodevalancheDesktopHarnessCommands,
  type CodevalancheDesktopHarnessCommandsInput,
} from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
import { resolveCodevalancheNativeCompactionCapability } from "@/lib/desktop/codevalancheNativeCompactionCapability"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"

// Prompt expansion uses POST to carry the command arguments. It only reads the local source.
const readHarnessPrompt = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/** Native command preparation and the compact action keep the same rendered binding. */
export function useCodevalancheStudioCompaction(options: {
  input: CodevalancheStudioChatPanelProps
  binding: string
  recording?: boolean
  currentBindingRef: RefObject<string>
  catalog: { binding: string; status: "loading" | CodevalancheDesktopHarnessCommands["status"]; catalog?: CodevalancheDesktopHarnessCommands }
  /** The slash catalog's single owner: a fresh answer is reused, one in flight is joined, otherwise one new request. */
  ensureCatalog: () => Promise<CodevalancheDesktopHarnessCommands | null>
  /** A listed prompt source changed: ask the owner for one read-only refresh. Never re-sends anything. */
  refreshCatalogAfterSourceChange: () => void
  request: CodevalancheDesktopHarnessCommandsInput | null
  requestCatalog: () => void
}) {
  const { input, binding, currentBindingRef, catalog, request, ensureCatalog, refreshCatalogAfterSourceChange } = options
  const controllersRef = useRef(new Set<AbortController>())
  useEffect(() => () => {
    for (const controller of controllersRef.current) controller.abort()
    controllersRef.current.clear()
  }, [binding])

  // A typed /compact is read the same with a run live (owner, 11 Oct 2026): the
  // send door decides at send time, and queues it for after the live turn.
  async function prepareBoundHarnessInvocation(text: string) {
    if (currentBindingRef.current !== binding || !request) return null
    const controller = new AbortController()
    controllersRef.current.add(controller)
    try {
      // Menu, typed command and compact control share one current catalog (QSV-03a); plain text never asks for one.
      const boundCatalog = isCodevalancheHarnessSlashText(text) ? await ensureCatalog() : undefined
      if (controller.signal.aborted || currentBindingRef.current !== binding || boundCatalog === null) return null
      const invocation = await prepareCodevalancheDesktopHarnessCommandInvocation(request, text, {
        fetchImpl: readHarnessPrompt, signal: controller.signal, ...(boundCatalog ? { catalog: boundCatalog } : {}),
      })
      if (controller.signal.aborted || currentBindingRef.current !== binding) return null
      // The server refused a listed source that changed or vanished. The refusal stands and the draft
      // is untouched; only the listing is asked for again, so the user's next explicit invocation reads it.
      if (invocation.kind === "unsupported" && invocation.reason === "prompt-source-changed") refreshCatalogAfterSourceChange()
      return invocation
    } finally { controllersRef.current.delete(controller) }
  }

  const capability = resolveCodevalancheNativeCompactionCapability(catalog.binding === binding ? catalog.catalog : null)
  // A live run is no reason either (owner, 11 Oct 2026): the button sends
  // "/compact" through the same door as a typed one, which queues it for after
  // the live turn. Only a send still being handed over waits (a moment).
  const available = capability.manual && !input.isSubmittingPrompt
    && !input.readOnlyReason && Boolean(input.conversation?.entries.length)
    && !input.agentPrompt.trim() && input.pendingAttachments.length === 0 && input.composerReferences.length === 0
  const availableRef = useRef(available)
  availableRef.current = available
  const scope = JSON.stringify([binding, input.selectedChatModelId, input.selectedChatRunModelChoice, input.desktopAgentProjection?.runId])
  const entries = input.conversation?.entries
  const [armed, setArmed] = useState<{ scope: string; entries: NonNullable<typeof entries> } | null>(null)
  const autoReady = available && capability.automatic === "supported" && !!input.conversationId
    && !input.agentPrompt && !input.composerHasAnnotationNotes && !input.recoveryContinuePending
    && !input.desktopAgentProjection?.contextOccupancyInvalidated && input.contextOccupancySnapshot?.status !== "live"
    && !options.recording && !input.isRunningAgent && !input.pendingPrompt && !input.activeGoal
    && !input.queuedPrompts?.length && !input.queueMigrationConflict && !input.usageLimitWarning
    && !input.desktopAgentProjection?.pendingApproval && !input.desktopAgentProjection?.pendingRemoteApproval
  // Reports are immutable. Recheck a replaced history only while armed: an edit can keep both id and length.
  const current = useMemo(() => {
    if (!autoReady || !entries || armed?.scope !== scope) return null
    if (armed.entries === entries) return armed
    if (armed.entries.length !== entries.length) return null
    return entries.every((row, i) => {
      const previous = armed.entries[i]!
      return row === previous || (row.id === previous.id && row.kind === previous.kind && row.body === previous.body
        && row.status === previous.status && row.attachments === previous.attachments)
    }) ? armed : null
  }, [armed, autoReady, entries, scope])
  const autoRef = useRef(current)
  autoRef.current = current
  const sending = useRef<AbortSignal | "manual" | null>(null)
  useEffect(() => () => {
    if (sending.current !== "manual") sending.current = null
  }, [scope])
  useEffect(() => {
    if (armed && !current) setArmed(null)
  }, [armed, current])
  const pendingStart = () => input.isPendingInitialStartNow?.() || input.isRecoveryContinuePendingNow?.()
  async function compactBoundSession(early?: AbortSignal) {
    // An abandoned catalog read must neither block a fresh arm nor clear it on arrival.
    if (sending.current === "manual" || (sending.current && !sending.current.aborted)) return
    if (early && (early.aborted || !armed || armed !== autoRef.current)) return
    const attempt = early ?? "manual"
    sending.current = attempt
    try { await dispatchCompact(early) }
    finally {
      if (sending.current === attempt) {
        sending.current = null
        setArmed(value => value === armed ? null : value)
      }
    }
  }
  async function dispatchCompact(early?: AbortSignal) {
    if (!available || (early && pendingStart()) || (input.chatInputRef.current?.value ?? input.agentPrompt).trim()) return
    const invocation = await prepareBoundHarnessInvocation("/compact")
    if (!invocation || currentBindingRef.current !== binding || !availableRef.current) return
    if (early && (early.aborted || armed !== autoRef.current || pendingStart() || document.visibilityState !== "visible" || !input.chatInputRef.current?.isConnected
      || input.chatInputRef.current.value !== "" || input.chatInputRef.current.readOnly || input.chatInputRef.current.disabled)) return
    if (invocation.kind !== "native") { input.onComposerValidationError(studioT("studio.composer.commandUnavailable")); return }
    const textarea = input.chatInputRef.current
    if (!textarea || textarea.value.trim()) return
    textarea.value = "/compact"
    input.onChangeAgentPrompt("/compact")
    // A refused automatic command is not a user's draft. Even an identical retyped command belongs to the user.
    let edited = false
    const noteEdit = () => { edited = true }
    if (early) textarea.addEventListener("input", noteEdit, { once: true })
    try {
      const outcome = await input.onRunAgentLoop({ preventDefault() {} } as FormEvent<HTMLFormElement>, null, {
        capturedAt: new Date().toISOString(), executionContext: input.composerExecutionContext,
      })
      if (early && sending.current === early && (outcome === "refused" || outcome === "busy") && !edited && currentBindingRef.current === binding
        && input.chatInputRef.current === textarea && textarea.isConnected && textarea.value === "/compact") {
        textarea.value = ""
        input.onChangeAgentPrompt("")
      }
    } finally { if (early) textarea.removeEventListener("input", noteEdit) }
  }
  return {
    prepareBoundHarnessInvocation,
    compaction: {
      available, automatic: capability.automatic, onOpen: options.requestCatalog,
      armed: !!current, autoReady, onArm: () => setArmed(!current && autoReady && entries ? { scope, entries } : null),
      onEarly: (signal: AbortSignal) => { void compactBoundSession(signal) },
      onCompact: () => { void compactBoundSession() },
    },
  }
}
