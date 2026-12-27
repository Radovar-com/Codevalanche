"use client"
import { replyJson } from "./replyJson.ts"
import { readServicePanel } from "../../../lib/generated/contracts/workspace-routes/service-panel-reads.ts"
import { redactSecretLikePlainText } from "@/lib/agent/codevalancheSecretLikeRedaction.ts"
import { useEffect, useRef, useState } from "react"
import { useCodevalancheStudioClosedProject } from "./codevalancheStudioHomeBoardsStore.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { ServiceAction, ServiceId, type ConnectedServiceAction, type ConnectedServiceId } from "@/lib/desktop/connected-services/serviceActionContracts.ts"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"

type ActiveRunController = {
  scopeKey: string
  setActive: (next: boolean) => void
}

export function useConnectedServiceConversation(workspaceId: string | null, conversationId: string, active: boolean) {
  const suspended = useCodevalancheStudioClosedProject(workspaceId) && !active
  const key = JSON.stringify([workspaceId, conversationId])
  const [snapshot, setSnapshot] = useState<{key:string; actions:ConnectedServiceAction[];available:ConnectedServiceId[];failed:boolean;folderMissing:boolean} | null>(null)
  const activeRef = useRef(active)
  useEffect(() => { activeRef.current = active }, [active])
  const runControlRef = useRef<ActiveRunController | null>(null)

  useEffect(() => {
    if (!workspaceId) return
    if (suspended) {
      // Changes while closed are not observed. Reopening must wait for fresh availability.
      setSnapshot(null)
      return
    }
    const controller = new AbortController()
    let generation = 0
    let hasCurrentAvailability = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let isActive = activeRef.current
    let focusAttached = false

    const read = async () => {
      const turn = ++generation
      hasCurrentAvailability = false
      clearTimeout(timer)
      timer = undefined
      let refused = false
      try {
        const route = codevalancheRoutePath("/api/codevalanche-desktop/connected-services")
        const query = new URLSearchParams({ workspaceId, conversationId })
        const response = await requestCodevalancheRoute(`${route}?${query}`, {
          cache: "no-store",
          signal: controller.signal,
        })
        const value = readServicePanel(await replyJson(response), response.status)
        if (value.kind === "folderMissing") {
          if (!controller.signal.aborted && generation === turn) setSnapshot({key,actions:[],available:[],failed:false,folderMissing:true})
          return
        }
        if (!response.ok || value.kind !== "read") throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.connectedServicesInvalidResponse, "")
        const actions = value.actions.map((row: unknown) => ServiceAction.parse(row)), available = value.available.map((id: unknown) => ServiceId.parse(id))
        // Project labels can be supplied by a remote service. Apply the same
        // boundary before the row can reach details, a private review or export.
        if (actions.some((row: ConnectedServiceAction) => [row.target, row.link ?? ""].some(text =>
          /\bBearer\s+\S|\b(?:access_token|token|password|secret|api[_-]?key)\s*[:=]\s*\S/iu.test(text)
          || redactSecretLikePlainText(text, { policy: "diagnostic" }) !== text
        ))) {
          refused = true
          throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.connectedServicesInvalidResponse, "")
        }
        if (!controller.signal.aborted && generation === turn) {
          hasCurrentAvailability = true
          setSnapshot({key,actions,available,failed:false,folderMissing:false})
        }
      } catch {
        // What was done stays done after a failed read: only the availability is
        // unknown. A response refused for a credential still clears the rows.
        if (!controller.signal.aborted && generation === turn) setSnapshot(previous => ({key,actions:!refused && previous?.key === key ? previous.actions : [],available:[],failed:true,folderMissing:false}))
      } finally {
        if (generation === turn && isActive && !controller.signal.aborted) timer = setTimeout(read, 5000)
      }
    }

    const syncActiveFocus = (attach: boolean) => {
      if (attach === focusAttached) return
      focusAttached = attach
      if (attach) window.addEventListener("focus", read)
      else window.removeEventListener("focus", read)
    }

    const setActive = (next: boolean) => {
      if (controller.signal.aborted || next === isActive) return
      isActive = next
      syncActiveFocus(next)
      if (next) {
        // A pending or failed read cannot establish which account is active.
        // Start a newer generation so a late idle response can't replace it.
        if (!hasCurrentAvailability) void read()
        else timer = setTimeout(read, 5000)
      } else {
        clearTimeout(timer)
        timer = undefined
        // Turn end: read once so a fast (< 5 s) first agent action is observed immediately.
        void read()
      }
    }

    const control: ActiveRunController = { scopeKey: key, setActive }
    runControlRef.current = control
    syncActiveFocus(isActive)
    void read()
    // A settings change or returning to the app rechecks availability without a background idle poll.
    const refresh = () => { if (!isActive) void read() }
    const unsubscribeWake = subscribeToCodevalancheWake(refresh)
    window.addEventListener("codevalanche-connected-services-changed", read)
    return () => {
      if (runControlRef.current === control) runControlRef.current = null
      controller.abort()
      clearTimeout(timer)
      unsubscribeWake()
      window.removeEventListener("codevalanche-connected-services-changed", read)
      syncActiveFocus(false)
    }
  }, [workspaceId, conversationId, key, suspended])

  useEffect(() => {
    const control = runControlRef.current
    if (control && control.scopeKey === key) control.setActive(active)
  }, [active, key])

  return snapshot?.key === key ? snapshot : {actions:[],available:[],failed:false,folderMissing:false}
}
