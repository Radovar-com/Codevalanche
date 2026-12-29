"use client"

import { isRecord } from "../../../lib/isRecord.ts"
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { parseCodevalancheFigmaUrl, isCodevalancheFigmaHostUrl } from "@/lib/codevalanche/browser/codevalancheFigmaUrl.ts"
import type { CodevalancheUserBrowserTab, CodevalancheUserBrowserTabsState } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import type { CodevalancheDesktopBrowserHistoryEntry } from "@/lib/desktop/codevalancheDesktopBrowserDataStore"
import { CodevalancheStudioBrowserFigmaBar } from "./CodevalancheStudioBrowserFigmaBar"
import { CodevalancheStudioBrowserFigmaStart } from "./CodevalancheStudioBrowserFigmaStart"
import { formatCodevalancheStudioBrowserFigmaTabLabel, isCodevalancheStudioBrowserFigmaTab } from "./codevalancheStudioBrowserNewTabMenu"
import { listCodevalancheStudioFigmaRecentFiles, readCodevalancheStudioFigmaTabSelection, resolveCodevalancheStudioFigmaComparePromptKey } from "./codevalancheStudioFigmaModel"
import { publishCodevalancheStudioFigmaContext, resetCodevalancheStudioFigmaContextDismissal } from "./codevalancheStudioFigmaContextStore"
import { openCodevalancheUserBrowserFigmaTab } from "./codevalancheStudioUserBrowserTabsModel"
import { readCodevalancheUserBrowserHistory } from "./codevalancheStudioUserBrowserHistory"
import { useCodevalancheStudioFigmaConnection } from "./useCodevalancheStudioFigmaConnection"

/**
 * The Browser panel's Figma tab (22 Oct 2026): its start screen, the bar over
 * an open file, the composer chip's selection and "Compare with the app". The
 * page itself is figma.com in the panel's own native view; nothing of ours
 * runs inside it, so annotate stays off there and the agent reads the design
 * through the Figma connection.
 */
export function useCodevalancheStudioBrowserPanelFigma(input: {
  activeTab: CodevalancheUserBrowserTab | null
  conversationId: string | null
  workspaceId: string
  serverHistory: readonly CodevalancheDesktopBrowserHistoryEntry[]
  previewRunning: boolean
  /** Puts text in this conversation's composer, unsent. */
  onAddToComposer?: (prompt: string) => void
  setNotice: (notice: string | null) => void
  tabsStateRef: { readonly current: CodevalancheUserBrowserTabsState }
  setTabsState: Dispatch<SetStateAction<CodevalancheUserBrowserTabsState>>
  navigateTabTo: (tabId: string, url: string) => void
  rememberVisit: (workspaceId: string, url: string, title: string, tabId?: string) => void
  isHttpUrl: (url: string) => boolean
}): {
  /** Why annotate is off on this tab, or null where it may run. */
  annotateUnavailableReason: string | null
  openFigmaTab: () => void
  /** The start screen, on a Figma tab without a file; null otherwise. */
  start: ReactNode
  /** The bar over an open Figma file; null otherwise. */
  bar: ReactNode
} {
  const { activeTab } = input
  const startVisible = activeTab?.kind === "figma" && !activeTab.url
  const barFileName = activeTab?.url && isCodevalancheStudioBrowserFigmaTab(activeTab) ? formatCodevalancheStudioBrowserFigmaTabLabel(activeTab) : null
  const [barCollapsed, setBarCollapsed] = useState(false)
  // The open Figma file and frame, from the committed address, for this conversation's composer chip.
  const selection = activeTab?.url && isCodevalancheStudioBrowserFigmaTab(activeTab) ? readCodevalancheStudioFigmaTabSelection(activeTab) : null
  const [publisher] = useState(() => Symbol("codevalanche-browser-figma"))
  const conversationId = input.conversationId
  const selectionUrl = selection?.url ?? null
  const selectionFileName = selection?.fileName ?? null
  const selectionKey = selection?.selectionKey ?? null
  useEffect(() => {
    publishCodevalancheStudioFigmaContext(publisher, selectionUrl && selectionFileName && selectionKey
      ? { conversationId, context: { url: selectionUrl, fileName: selectionFileName }, selectionKey }
      : null)
  }, [publisher, conversationId, selectionUrl, selectionFileName, selectionKey])
  useEffect(() => () => publishCodevalancheStudioFigmaContext(publisher, null), [publisher])
  const connection = useCodevalancheStudioFigmaConnection({ workspaceId: input.workspaceId, active: startVisible })
  const recentFiles = useMemo(
    () => startVisible || barFileName
      ? listCodevalancheStudioFigmaRecentFiles({ server: input.serverHistory, local: readCodevalancheUserBrowserHistory(input.workspaceId) })
      : [],
    [startVisible, barFileName, input.workspaceId, input.serverHistory],
  )
  const onFigma = Boolean(activeTab && (activeTab.kind === "figma" || isCodevalancheFigmaHostUrl(activeTab.url)))

  function openFigmaTab() {
    input.setNotice(null)
    input.setTabsState((current) => openCodevalancheUserBrowserFigmaTab(current))
  }

  /** The start screen and bar open a file in the Figma tab itself: figma.com, in the browser's own profile. */
  function openFile(url: string) {
    const tabs = input.tabsStateRef.current
    const tab = tabs.tabs.find((candidate) => candidate.id === tabs.activeTabId)
    if (!tab || !isCodevalancheStudioBrowserFigmaTab(tab) || !input.isHttpUrl(url)) return
    input.setNotice(null)
    input.navigateTabTo(tab.id, url)
    input.rememberVisit(input.workspaceId, url, "", tab.id)
  }

  /** "Compare with the app": the person's own request, in their language, waits in the composer; nothing is sent. */
  function compareWithApp() {
    if (!input.onAddToComposer || !selection) return
    // Compare explicitly includes the selected design again, even after ×.
    publishCodevalancheStudioFigmaContext(publisher, {
      conversationId, selectionKey: selection.selectionKey,
      context: { url: selection.url, fileName: selection.fileName },
    })
    resetCodevalancheStudioFigmaContextDismissal()
    input.onAddToComposer(studioT(resolveCodevalancheStudioFigmaComparePromptKey({ previewRunning: input.previewRunning })))
    input.setNotice(studioT("studio.figma.compare.ready"))
  }

  return {
    annotateUnavailableReason: onFigma ? studioT("studio.figma.annotateUnavailable") : null,
    openFigmaTab,
    start: startVisible ? (
      <CodevalancheStudioBrowserFigmaStart
        connection={connection.connection}
        progress={connection.progress}
        recentFiles={recentFiles}
        onConnect={connection.connect}
        onRefresh={connection.refresh}
        onSignIn={connection.signIn}
        onCancelConnect={connection.cancel}
        onOpenFile={openFile}
      />
    ) : null,
    bar: barFileName ? (
      <>
      <CodevalancheStudioBrowserFigmaBar
        fileName={barFileName}
        recentFiles={recentFiles}
        collapsed={barCollapsed}
        onToggleCollapsed={() => setBarCollapsed((current) => !current)}
        onOpenFile={openFile}
        onOpenOtherFile={openFigmaTab}
        onCompare={selection?.hasFrame && input.onAddToComposer ? compareWithApp : undefined}
      />
      {selection?.hasFrame && !barCollapsed ? <FigmaFileInspector key={JSON.stringify([input.workspaceId,conversationId,activeTab?.id,parseCodevalancheFigmaUrl(selection.url)?.fileKey])} url={selection.url} add={input.onAddToComposer}/> : null}
      </>
    ) : null,
  }
}

type FrameRead = {
  name: string
  width: number | null
  height: number | null
  layers: string[]
  comments: { author: string; message: string }[] | null
  image: string | null
}

/** The frame the engine read from Figma; a part it could not read is a part Figma did not give. */
function readFigmaFrame(answer: unknown): FrameRead | null {
  if (!isRecord(answer) || answer.ok !== true || !isRecord(answer.frame)) return null
  const { name, width, height, layers, comments, image } = answer.frame
  if (!Array.isArray(layers)) return null
  return {
    name: typeof name === "string" ? name : "",
    width: typeof width === "number" ? width : null,
    height: typeof height === "number" ? height : null,
    layers: layers.filter(layer => typeof layer === "string"),
    comments: Array.isArray(comments) ? comments.flatMap(row => isRecord(row) && typeof row.author === "string" && typeof row.message === "string"
      ? [{ author: row.author, message: row.message }] : []) : null,
    image: typeof image === "string" ? image : null,
  }
}

type InspectorProps = { url: string; add?: (message: string) => void }

function FigmaFileInspector(props: InspectorProps) {
  // Deliberately not in the tab history, workspace state or persistent storage.
  const credential = useRef("")
  useEffect(() => () => { credential.current = "" }, [])
  return <FigmaInspector key={props.url} {...props} credential={credential}/>
}

function FigmaInspector({ url, add, credential }: InspectorProps & { credential: { current: string } }) {
  const [remember, setRemember] = useState(() => Boolean(credential.current))
  const [inspection, setInspection] = useState<"closed" | "prompt" | "loading" | "failed" | FrameRead>("closed")
  const open = inspection !== "closed"
  const frame = typeof inspection === "object" ? inspection : null
  const busy = inspection === "loading"
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const link = parseCodevalancheFigmaUrl(url)
  if (!link?.nodeId) return null

  async function inspect(secret: string) {
    if (!link?.nodeId || request.current) return
    const controller = new AbortController()
    request.current = controller
    setInspection("loading")
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/plugins"), {
        method: "POST", signal: controller.signal, headers: {"content-type": "application/json"},
        body: JSON.stringify({ action: "read_figma_frame", fileKey: link.fileKey, nodeId: link.nodeId, secret }),
      })
      const data = response.ok ? readFigmaFrame(await response.json()) : null
      if (controller.signal.aborted) return
      if (data) {
        credential.current = remember ? secret : ""
        setInspection(data)
      } else {
        credential.current = ""
        setInspection("failed")
      }
    } catch {
      if (!controller.signal.aborted) {
        credential.current = ""
        setInspection("failed")
      }
    }
    finally {
      if (request.current === controller) request.current = null
    }
  }

  return <section className="mx-1 mb-1 cv-figma-inspection shrink-0 space-y-2 overflow-auto text-xs text-[var(--cv-fg-secondary)]">
    <div className="flex flex-wrap items-center justify-between gap-1">
    <Button type="button" size="sm" variant="ghost" aria-expanded={open} data-testid="figma-inspect" onClick={()=>{
      request.current?.abort()
      request.current = null
      setInspection(open ? "closed" : "prompt")
      if (!open && credential.current) void inspect(credential.current)
    }}>{settingsT(open ? "settings.plugins.details.close" : "settings.plugins.access.inspect")}</Button>
    {open && frame && add ? <Button type="button" size="sm" variant="outline" data-testid="figma-add-context" onClick={() => {
      // Only include the visible selection as data in an editable draft.
      // No personal token, signed render URL or binary image leaves this panel.
      const { name, width, height, layers, comments } = frame
      add(JSON.stringify({ figma: { url: link.canonicalUrl, name, width, height, layers, comments } }, null, 2))
    }}>{studioT("studio.remaining.addToChat")}</Button> : null}
    </div>
    {open && busy ? <p role="status">{settingsT("settings.plugins.access.inspect")}…</p> : null}
    {open && !busy && (!frame || remember) ? <label className="flex items-center gap-2 px-2">
      <Switch data-testid="figma-remember" checked={remember} onCheckedChange={enabled => {
        if (!enabled) credential.current = ""
        setRemember(enabled)
      }}/>
      {settingsT("settings.plugins.access.figmaRemember")}
    </label> : null}
    {open && !busy && !frame ? <form className="space-y-2 p-2" onSubmit={event=>{
      event.preventDefault()
      const input = event.currentTarget.elements.namedItem("personal") as HTMLInputElement
      const value = input.value.trim()
      input.value = ""
      void inspect(value)
    }}>
      <label>{settingsT(remember ? "settings.plugins.access.token" : "settings.plugins.access.figmaToken")}
        <Input data-testid="figma-secret" name="personal" type="password" autoComplete="off" required minLength={8}/>
      </label>
      {inspection === "failed" ? <p role="alert">{settingsT("settings.plugins.access.failed")}</p> : null}
      <Button type="submit" size="sm" data-testid="figma-read">{settingsT("settings.plugins.access.inspect")}</Button>
    </form> : null}
    {open && frame ? <div className="space-y-2 break-words rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-3">
      <strong className="text-sm text-[var(--cv-fg)]">{frame.name}</strong>
      {frame.width != null && frame.height != null ? <span className="ms-2">{Math.round(frame.width)} × {Math.round(frame.height)}</span> : null}
      {frame.image?.startsWith("data:image/png;base64,") ? <img className="max-h-48 max-w-full object-contain" src={frame.image} alt={frame.name}/> :
        <p>{settingsT("settings.plugins.access.preview")}</p>}
      <div className="flex flex-wrap gap-1">{frame.layers.map((name, i) => <span key={i} className="max-w-full rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1">{name}</span>)}</div>
      <p className="font-semibold">{settingsT("settings.plugins.access.comments")} · {frame.comments?.length ?? "—"}</p>
      {frame.comments?.map((row,i)=><p key={i}><strong>{row.author}</strong> {row.message}</p>)}
    </div> : null}
  </section>
}
