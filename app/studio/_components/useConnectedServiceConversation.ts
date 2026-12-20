"use client"
import { redactSecretLikePlainText } from "@/lib/agent/codevalancheSecretLikeRedaction.ts"
import { useEffect, useState } from "react"
import { useCodevalancheStudioClosedProject } from "./codevalancheStudioHomeBoardsStore.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { ServiceAction, ServiceId, type ConnectedServiceAction, type ConnectedServiceId } from "@/lib/desktop/connected-services/serviceActionContracts.ts"
import { subscribeToCodevalancheWake } from "@/lib/ui/codevalancheWakeSignal"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"
export function useConnectedServiceConversation(workspaceId: string | null, conversationId: string, active: boolean) {
  const suspended = useCodevalancheStudioClosedProject(workspaceId) && !active
  const key = JSON.stringify([workspaceId, conversationId])
  const [snapshot, setSnapshot] = useState<{key:string; actions:ConnectedServiceAction[];available:ConnectedServiceId[];failed:boolean;folderMissing:boolean} | null>(null)
  useEffect(() => {
    if (!workspaceId) return
    if (suspended) {
      // Changes while closed are not observed. Reopening must wait for fresh availability.
      setSnapshot(null)
      return
    }
    const controller = new AbortController()
    let generation = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const turn = ++generation
      clearTimeout(timer)
      try {
        const route = codevalancheRoutePath("/api/codevalanche-desktop/connected-services")
        const query = new URLSearchParams({ workspaceId, conversationId })
        const response = await requestCodevalancheRoute(`${route}?${query}`, {
          cache: "no-store",
          signal: controller.signal,
        })
        const value = await response.json()
        if (value.error === "workspace_folder_missing") {
          if (!controller.signal.aborted && generation === turn) setSnapshot({key,actions:[],available:[],failed:false,folderMissing:true})
          return
        }
        if (!response.ok || value.ok !== true || !Array.isArray(value.actions) || value.actions.length > 500 || !Array.isArray(value.available) || value.available.length > 4) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.connectedServicesInvalidResponse, "")
        const actions = value.actions.map((row: unknown) => ServiceAction.parse(row)), available = value.available.map((id: unknown) => ServiceId.parse(id))
        // Project labels can be supplied by a remote service. Apply the same
        // boundary before the row can reach details, a private review or export.
        if (actions.some((row: ConnectedServiceAction) => [row.target, row.link ?? ""].some(text =>
          /\bBearer\s+\S|\b(?:access_token|token|password|secret|api[_-]?key)\s*[:=]\s*\S/iu.test(text)
          || redactSecretLikePlainText(text, { policy: "diagnostic" }) !== text
        ))) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.connectedServicesInvalidResponse, "")
        if (!controller.signal.aborted && generation === turn) setSnapshot({key,actions,available,failed:false,folderMissing:false})
      } catch {
        if (!controller.signal.aborted && generation === turn) setSnapshot({key,actions:[],available:[],failed:true,folderMissing:false})
      } finally {
        if (active && !controller.signal.aborted && generation === turn) timer = setTimeout(read, 5000)
      }
    }
    void read()
    // A settings change or returning to the app rechecks availability without a background idle poll.
    const refresh = () => { if (!active) void read() }
    const unsubscribeWake = subscribeToCodevalancheWake(refresh)
    window.addEventListener("codevalanche-connected-services-changed",read)
    // Idle scopes already read through the shared wake on focus. Active scopes
    // keep their immediate focus read while their periodic refresh is running.
    if (active) window.addEventListener("focus", read)
    return () => {
      controller.abort()
      clearTimeout(timer)
      unsubscribeWake()
      window.removeEventListener("codevalanche-connected-services-changed", read)
      if (active) window.removeEventListener("focus", read)
    }
  }, [workspaceId,conversationId,key,active,suspended])
  return snapshot?.key === key ? snapshot : {actions:[],available:[],failed:false,folderMissing:false}
}
