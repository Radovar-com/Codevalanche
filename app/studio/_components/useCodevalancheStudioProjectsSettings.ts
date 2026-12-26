"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { readCodevalancheProjectsErrorMessageKey, type ProjectsErrorMessageKey } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { changeCodevalancheStudioProjectsConfiguration, changeCodevalancheStudioProjectsDataPolicy, changeCodevalancheStudioProjectsAutonomy, changeCodevalancheStudioProjectsSettings, fetchCodevalancheStudioProjectsSettings, CodevalancheProjectsSettingsAuthorizationError,
  type CodevalancheProjectsConfigurationPatch,
  type CodevalancheProjectsConfigureSeed,
  type CodevalancheProjectsAutonomyMode,
  type CodevalancheProjectsSettingsAction, type CodevalancheProjectsSettingsView } from "./codevalancheStudioProjectsSettingsModel.ts"
import { appendCodevalancheStudioProjectResources, CodevalancheProjectsResourceInventoryChanged,
  fetchCodevalancheStudioProjectResources, type CodevalancheProjectsResourceInventory } from "./codevalancheStudioProjectsResourcesModel.ts"

/** Availability is read on the person's menu action; no idle timer or model request is involved. */
export function useCodevalancheStudioProjectsSettings(workspaceId: string, menuOpen: boolean, configureSeed?: CodevalancheProjectsConfigureSeed) {
  const router = useRouter()
  const [view, setView] = useState<CodevalancheProjectsSettingsView | null>(null)
  const [open, setOpenState] = useState(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [failedMessageKey, setFailedMessageKey] = useState<ProjectsErrorMessageKey>("studio.projects.errors.failed")
  const [authorizationFailed, setAuthorizationFailed] = useState(false)
  const alive = useRef(true)
  const busy = useRef(false)
  const authorizationEpoch = useRef(0)
  const configureRequest = useRef<{ seed: string; requestId: string } | null>(null)
  const resourceRequest = useRef<AbortController | null>(null)
  const [resourceInventory, setResourceInventory] = useState<CodevalancheProjectsResourceInventory | null>(null)
  const [resourcesOpened, setResourcesOpened] = useState(false)
  const [resourcesPending, setResourcesPending] = useState(false)
  const [resourcesError, setResourcesError] = useState<"changed" | "failed" | null>(null)
  const [resourcesMessageKey, setResourcesMessageKey] = useState<ProjectsErrorMessageKey | undefined>()
  const clearResources = useCallback(() => {
    resourceRequest.current?.abort()
    resourceRequest.current = null
    setResourceInventory(null); setResourcesOpened(false); setResourcesPending(false); setResourcesError(null); setResourcesMessageKey(undefined)
  }, [])
  const rejectAuthorization = useCallback(() => {
    authorizationEpoch.current += 1
    configureRequest.current = null
    setView(null); setAuthorizationFailed(true); setFailed(false)
    clearResources()
  }, [clearResources])
  const setOpen = useCallback((next: boolean) => { setOpenState(next); if (!next) clearResources() }, [clearResources])
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => () => { resourceRequest.current?.abort() }, [])
  const sourceRunId = configureSeed?.sourceRunId, sourceConversationId = configureSeed?.conversationId, sourceModelId = configureSeed?.effectiveModelId
  useEffect(() => {
    if (!menuOpen) return
    const controller = new AbortController()
    const epoch = authorizationEpoch.current
    clearResources()
    setView(null); setFailed(false)
    const seed = sourceRunId && sourceConversationId && sourceModelId !== undefined
      ? { sourceRunId, conversationId: sourceConversationId, effectiveModelId: sourceModelId } : undefined
    void fetchCodevalancheStudioProjectsSettings(workspaceId, controller.signal, seed).then(next => {
      if (!controller.signal.aborted && epoch === authorizationEpoch.current) { setView(next); setAuthorizationFailed(false); setFailed(false) }
    }).catch(error => {
      if (controller.signal.aborted || epoch !== authorizationEpoch.current) return
      setView(null)
      // A failed read is reported, so a caller that asked for the dialog can stop waiting and try again.
      if (error instanceof CodevalancheProjectsSettingsAuthorizationError) rejectAuthorization()
      else { setFailedMessageKey(readCodevalancheProjectsErrorMessageKey(error)); setFailed(true) }
    })
    return () => controller.abort()
  }, [workspaceId, menuOpen, sourceRunId, sourceConversationId, sourceModelId, clearResources, rejectAuthorization])

  const applyChange = async (update: () => Promise<CodevalancheProjectsSettingsView | null>) => {
    if (!view || authorizationFailed || busy.current) return
    busy.current = true
    const epoch = authorizationEpoch.current
    setPending(true)
    setFailed(false)
    try {
      const next = await update()
      if (alive.current && epoch === authorizationEpoch.current) setView(next)
      return true
    } catch (error) {
      if (alive.current && epoch === authorizationEpoch.current) {
        if (error instanceof CodevalancheProjectsSettingsAuthorizationError) {
          rejectAuthorization()
        } else {
          setFailedMessageKey(readCodevalancheProjectsErrorMessageKey(error)); setFailed(true)
          // Something else changed the settings meanwhile (another window, the engine): the next try starts from what is saved now.
          const saved = await fetchCodevalancheStudioProjectsSettings(workspaceId).catch(() => null)
          if (saved && alive.current && epoch === authorizationEpoch.current) setView(saved)
        }
      }
      return false
    } finally {
      busy.current = false
      if (alive.current) setPending(false)
    }
  }
  const change = (action: CodevalancheProjectsSettingsAction) => {
    if (!view) return
    return applyChange(async () => {
      const seed = JSON.stringify([workspaceId, action, view.configure])
      if ((action === "configure" || action === "restart") && configureRequest.current?.seed !== seed) {
        const random = globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
        configureRequest.current = { seed, requestId: `projects-configure-${random}` }
      }
      const next = await changeCodevalancheStudioProjectsSettings({ workspaceId, view, action, requestId: configureRequest.current?.requestId ?? "" })
      if (action === "configure" || action === "restart") configureRequest.current = null
      if (action === "archive") setOpen(false)
      router.refresh()
      return next
    })
  }
  const changeAutonomy = (mode: CodevalancheProjectsAutonomyMode) => {
    if (!view) return
    return applyChange(() => changeCodevalancheStudioProjectsAutonomy({ workspaceId, view, mode }))
  }
  // n10 F3-V3: while the saved settings cannot be read, a save first asks the owner to replace them; the
  // caller's promise settles with the confirmed save, or with nothing when the owner cancels.
  // RV2-F3-V3-0002 N2: a reset starts from the locked values, where "continue after the limit" is on. The
  // confirmation shows the value this save keeps (the one just chosen, else the one on screen) and the owner
  // can change it there; the save sends that value.
  const [resetAsk, setResetAsk] = useState<{ patch: CodevalancheProjectsConfigurationPatch; resume: boolean; settle(saved: boolean | undefined): void } | null>(null)
  const changeConfiguration = (patch: CodevalancheProjectsConfigurationPatch): Promise<boolean | undefined> | undefined => {
    if (!view) return
    if (view.configuration?.unreadable === true) {
      if (resetAsk || busy.current) return
      const resume = patch.resumeAfterLimit ?? view.configuration.resumeAfterLimit !== false
      return new Promise(settle => setResetAsk({ patch, resume, settle }))
    }
    return applyChange(() => changeCodevalancheStudioProjectsConfiguration({ workspaceId, view, patch }))
  }
  const confirmReset = async () => {
    if (!view || !resetAsk || busy.current) return
    const saved = await applyChange(() => changeCodevalancheStudioProjectsConfiguration({ workspaceId, view, patch: { ...resetAsk.patch, resumeAfterLimit: resetAsk.resume }, resetUnreadable: true }))
    resetAsk.settle(saved)
    if (alive.current) setResetAsk(null)
  }
  const cancelReset = () => {
    if (!resetAsk || busy.current) return
    resetAsk.settle(undefined); setResetAsk(null)
  }
  const setResetResume = (resume: boolean) => {
    if (busy.current) return
    setResetAsk(ask => ask && { ...ask, resume })
  }
  const changeDataPolicy = (boundary: "inherit" | "device_only") => {
    if (!view) return
    return applyChange(() => changeCodevalancheStudioProjectsDataPolicy({ workspaceId, view, boundary }))
  }
  const loadResources = async (more = false) => {
    if (!view || authorizationFailed || resourceRequest.current || more && !resourceInventory?.nextCursor) return
    const previous = more ? resourceInventory : null
    const controller = new AbortController()
    resourceRequest.current = controller
    setResourcesOpened(true); setResourcesPending(true); setResourcesError(null); setResourcesMessageKey(undefined)
    if (!more) setResourceInventory(null)
    try {
      const next = await fetchCodevalancheStudioProjectResources({ workspaceId, signal: controller.signal,
        ...(previous?.nextCursor ? { page: { inventoryRevision: previous.inventoryRevision, cursor: previous.nextCursor } } : {}) })
      if (controller.signal.aborted || !alive.current) return
      setResourceInventory(appendCodevalancheStudioProjectResources(previous, next))
    } catch (error) {
      if (controller.signal.aborted || !alive.current) return
      if (error instanceof CodevalancheProjectsSettingsAuthorizationError) rejectAuthorization()
      else { setResourceInventory(null); setResourcesError(error instanceof CodevalancheProjectsResourceInventoryChanged ? "changed" : "failed")
        setResourcesMessageKey(error instanceof CodevalancheProjectsResourceInventoryChanged ? undefined : readCodevalancheProjectsErrorMessageKey(error)) }
    } finally {
      if (resourceRequest.current === controller) {
        resourceRequest.current = null
        if (alive.current) setResourcesPending(false)
      }
    }
  }
  return { view, open, setOpen, pending, failed, failedMessageKey, authorizationFailed, rejectAuthorization, change, changeAutonomy, changeConfiguration, changeDataPolicy,
    reset: { asking: resetAsk !== null, resume: resetAsk?.resume ?? true, setResume: setResetResume, confirm: confirmReset, cancel: cancelReset },
    resources: { opened: resourcesOpened, pending: resourcesPending, error: resourcesError, messageKey: resourcesMessageKey, inventory: resourceInventory,
      reload: () => loadResources(), more: () => loadResources(true) } }
}
