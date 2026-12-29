"use client"
import { useEffect, useRef, useState } from "react"
import { CodevalancheVercelSettings } from "../settings/_components/CodevalancheVercelSettings"
import { CodevalancheSupabaseSection } from "../settings/_components/CodevalancheSupabaseSection"
import { ConnectedServiceActionRow, ConnectedServiceHistory, SERVICE_NAMES } from "./ConnectedServiceChat"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"
import type { ConnectedServiceAction, ConnectedServiceId } from "@/lib/generated/contracts/workspace-routes/service-panel-reads.ts"
export function ConnectedServiceConversation({ actions, available, failed, folderMissing, workspaceId }: {
  actions: ConnectedServiceAction[]
  available: ConnectedServiceId[]
  failed: boolean
  folderMissing?: boolean
  workspaceId?: string | null
}) {
  useCodevalancheLocalization()
  const viewport = useRef<HTMLDivElement | null>(null)
  const following = useRef(true)
  const newest = actions.at(-1)
  const [review, setReview] = useState<{ key: string } | null>(null)
  const [completed, setCompleted] = useState<Partial<Record<ConnectedServiceId,string>>>({})
  const latest = {
    supabase: actions.findLast(action => action.service === "supabase"),
    vercel: actions.findLast(action => action.service === "vercel"),
  }
  const keyOf = (row:ConnectedServiceAction) => JSON.stringify([workspaceId,row.service,row.id,row.at,row.operation,row.target,row.link])
  const request = workspaceId && !failed && !folderMissing && review
    ? Object.values(latest).find(row => row?.outcome === "reconnect" && keyOf(row) === review.key) : null
  useEffect(() => { if (!request) setReview(null) }, [request])
  function close(done:boolean) {
    if (request && done) setCompleted(previous => ({...previous,[request.service]:keyOf(request)}))
    setReview(null)
  }
  useEffect(() => {
    if (following.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight
  }, [newest?.id, newest?.outcome])
  const reconnect = () => window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT,{detail:{section:"plugins"}}))
  function reconnectAction(action: ConnectedServiceAction) {
    if (action.service !== "supabase" && action.service !== "vercel") return reconnect
    if (!workspaceId || failed || folderMissing || action !== latest[action.service]
      || (action.service === "supabase" && action.operation === "publish")
      || completed[action.service] === keyOf(action)) return undefined
    return () => setReview({key:keyOf(action)})
  }
  if (!actions.length && !available.length && !failed && !folderMissing) return null
  return <div className="shrink-0 px-3">
    <div ref={viewport} className="max-h-[min(30vh,15rem)] overflow-y-auto" onScroll={event => {
      const element = event.currentTarget
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
    }}>{actions.slice(-10).map(action => <ConnectedServiceActionRow key={action.id} action={action} onReconnect={reconnectAction(action)}/>)}</div>
    {workspaceId && request && (request.service === "vercel"
      ? <CodevalancheVercelSettings key={keyOf(request)} workspaceId={workspaceId}
          reconnect={{target:request.target,link:request.link,close}}/>
      : <CodevalancheSupabaseSection key={keyOf(request)} workspaceId={workspaceId}
          reconnect={{target:request.target,link:request.link,change:request.operation === "change",close}}/>
    )}
    <div className="flex min-w-0 items-center justify-between gap-3 text-platform-caption text-[var(--cv-fg-muted)]">
      {available.length ? <span className="truncate">{t("studio.services.available",{services:available.map(id=>SERVICE_NAMES[id]).join(", ")})}</span> : null}
      {actions.length ? <ConnectedServiceHistory actions={actions}/> : null}
      {failed ? <span role="status">{t("studio.services.error")}</span> : null}
      {folderMissing ? <span role="status" data-testid="connected-services-folder-missing">{t("studio.start.missingProjectBody")}</span> : null}
    </div>
  </div>
}
