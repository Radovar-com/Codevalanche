"use client"

import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react"
import { BusyIndicator } from "@/components/ui/screen-states"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient.ts"
import { isCodevalancheReservedWorkspace } from "@/lib/codevalanche/workspace/workspaceReservedRole.ts"
import type { CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import type { CodevalancheSideChatParentModel } from "./codevalancheStudioSideChatModelRecovery"

import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { completedMixTurn, type MixProjectPort } from "./video/modelChoice"
import { takeStudioVideoOpen, useStudioVideoRequest, type StudioVideoStart } from "./codevalancheStudioVideoOpen"

const VideoEditor = lazy(() => import("./video/Editor"))

type MixClaim = {
  main?: {scope: string, open?:()=>void, prepare?:(text:string)=>void}
  owner: string | null
  setOwner: Dispatch<SetStateAction<string | null>>
  busy: boolean
}

export const StudioMixGate = createContext<MixClaim | null>(null)

// One claim per shell, including while the editor chunk loads. A secondary
// composer keeps its own scope and model; it does not borrow the rail's.
export function useStudioMixLaunch(scope?: string, shell?: MixClaim) {
  const inherited = useContext(StudioMixGate)
  const [local, setLocal] = useState<string | null>(null)
  const { owner, setOwner, busy } = shell ?? inherited ?? { owner: local, setOwner: setLocal, busy: false }
  const id = useId()
  const key = scope ? `${id}:${scope}` : null
  const launch = useCallback(() => setOwner(current => current ?? key), [key, setOwner])
  const close = useCallback(() => setOwner(current => current === key ? null : current), [key, setOwner])
  useLayoutEffect(() => key && owner === key ? close : undefined, [close, key, owner])
  return {
    prepare: !shell && scope && inherited?.main?.scope===scope ? inherited.main.prepare : undefined,
    active: key !== null && owner === key,
    open: key && !busy && !owner ? (!shell && inherited?.main?.scope===scope && inherited?.main?.open || launch) : undefined,
    close,
  }
}

export function useStudioPaneMix(input: {
  workspace: CodevalancheWorkspaceManifest
  tenantId: string
  userId: string
  conversationId: string
  browserRemote?: boolean
  busy: boolean
}) {
  const { workspace, tenantId, userId, conversationId } = input
  // A recording being edited in the browser pane keeps that pane mounted.
  const [recorder, setRecorder] = useState<"idle" | "kept">("idle")
  const kept = recorder === "kept"
  const busy = kept || input.busy
  const recording = useMemo(() => ({ kept, keep: (on: boolean) => setRecorder(on ? "kept" : "idle") }), [kept])
  const [surface, setSurface] = useState<"browser" | "desktop">("browser")
  const desktop = surface === "desktop"
  const [owner, setOwner] = useState<string | null>(null)
  useEffect(() => { if (readCodevalancheDesktopModeFromGlobal().enabled) setSurface("desktop") }, [])
  const fields = [tenantId, userId, workspace.id, workspace.rootDir, conversationId]
  const scope = JSON.stringify(fields)
  const gate = useMemo(() => ({ owner, setOwner, busy }), [owner, busy])
  const local = desktop && !input.browserRemote && !isCodevalancheReservedWorkspace(workspace)
    && workspace.lifecycle !== "creating" && /^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(workspace.rootDir)
    && fields.every(field => field?.trim() && !/[\p{Cc}\p{Cs}]/u.test(field))
  const rail = useStudioMixLaunch(local ? scope : undefined, gate)
  // Another screen chose a video for this conversation. The editor opens on it once, when the conversation is here.
  const request = useStudioVideoRequest()
  const [chosen, choose] = useState<{ scope: string, start: StudioVideoStart } | null>(null)
  const open = rail.open
  useEffect(() => {
    if (!request || !local || busy) return
    const start = takeStudioVideoOpen(workspace.id, conversationId)
    if (!start) return
    choose({ scope, start })
    open?.()
  }, [request, local, busy, workspace.id, conversationId, scope, open])
  const start = chosen?.scope === scope ? chosen.start : null
  const started = useCallback(() => choose(null), [])
  const [handler,setHandler]=useState<{scope:string;prepare:(text:string)=>void}>()
  const register=useCallback((prepare:(text:string)=>void)=>{
    const target={scope,prepare}
    setHandler(target)
    return ()=>setHandler(active=>active===target?undefined:active)
  },[scope])
  const prepare=rail.active&&handler?.scope===scope?handler.prepare:undefined
  const shared=useMemo(()=>local?{...gate,main:{scope,open:rail.open,prepare}}:gate,[gate,local,scope,rail.open,prepare])
  return { scope, gate:shared, rail, local, recording, register, start, started }
}

export function CodevalancheStudioPaneMix(input: {
  mix: ReturnType<typeof useStudioPaneMix>
  workspaceId: string
  conversationId: string
  addToChat: MixProjectPort["add"]
  entries: Parameters<typeof completedMixTurn>[0]
  selection: CodevalancheSideChatParentModel
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const { selection, mix: { scope, rail, register, start, started } } = input
  if (!rail.active) return null
  const modelChoice = selection.isCurrent && selection.workspaceId === input.workspaceId
    && selection.conversationId === input.conversationId ? selection.modelChoice : null
  const project: MixProjectPort | undefined = isDraftWorkspaceConversationId(input.conversationId) ? undefined : {
    register, add: input.addToChat, latest: completedMixTurn(input.entries), label: studioT("studio.remaining.addToChat"),
    chat: studioT("studio.controls.palette.groupChat"), draftHint: studioT("studio.projectActions.draft"),
  }
  return <CodevalancheStudioPanelBoundary name="mix" resetKey={scope}>
    <Suspense fallback={<BusyIndicator decorative />}>
      <VideoEditor project={project} key={scope} locale={translator.locale} scope={scope} modelChoice={modelChoice} onClose={rail.close}
        start={start} onStarted={started} />
    </Suspense>
  </CodevalancheStudioPanelBoundary>
}
