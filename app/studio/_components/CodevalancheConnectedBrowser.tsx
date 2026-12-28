"use client"

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Globe } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { connectedBrowserControl } from "./connectedBrowserBridge.ts"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"
import { useCodevalancheStudioCoordinatorConversationRole } from "./useCodevalancheStudioCoordinatorConversationRole.ts"
import type { ConnectedBrowserReply, ConnectedBrowserSession, ConnectedBrowserStep } from "@/lib/generated/contracts/studio-decision-replies"
import { translateCodevalancheStudio as t, type CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization"

type ChosenProfileOwner = { workspaceId: string; conversationId: string | null; tenantId: string; userId: string }

const brands = { chrome: "Chrome", edge: "Edge", brave: "Brave" }
function diagnosis(code?: string | null): CodevalancheStudioLocaleKey {
  switch (code) {
    case "browser_not_found": return "studio.connectedBrowser.notDetected"
    case "browser_host_missing": return "studio.connectedBrowser.missingHost"
    case "browser_host_conflict": return "studio.connectedBrowser.conflict"
    case "browser_host_write_failed":
    case "extension_write":
    case "extension_path": return "studio.connectedBrowser.hostWrite"
    case "browser_launch_failed": return "studio.connectedBrowser.launch"
    case "protocol_mismatch": return "studio.connectedBrowser.version"
    case "profile_disconnected":
    case "browser_disconnected": return "studio.connectedBrowser.disconnection"
    case "broker_unavailable": // The app could not open its local link: the same advice applies.
    default: return "studio.connectedBrowser.failed"
  }
}
const steps: Record<string, CodevalancheStudioLocaleKey> = {
  tab_open: "studio.connectedBrowser.opening", tab_close: "studio.connectedBrowser.closeTab",
  tabs_list: "studio.connectedBrowser.tabs", tab_select: "studio.connectedBrowser.tabs",
  navigate: "studio.connectedBrowser.navigating", reload: "studio.connectedBrowser.navigating",
  back: "studio.connectedBrowser.navigating", forward: "studio.connectedBrowser.navigating",
  click: "studio.connectedBrowser.clicking", double_click: "studio.connectedBrowser.clicking",
  hover: "studio.connectedBrowser.moving", scroll: "studio.connectedBrowser.moving", drag: "studio.connectedBrowser.moving",
  fill_form: "studio.connectedBrowser.filling", type: "studio.connectedBrowser.filling",
  select_option: "studio.connectedBrowser.filling", press_key: "studio.connectedBrowser.filling",
  wait_for: "studio.connectedBrowser.waiting", upload_file: "studio.connectedBrowser.uploading",
  screenshot: "studio.connectedBrowser.screenshot", handle_dialog: "studio.connectedBrowser.dialog",
  read_network: "studio.connectedBrowser.diagnostics", read_console: "studio.connectedBrowser.diagnostics",
}
function summary([action, state]: ConnectedBrowserStep) {
  const title = t(steps[action] ?? "studio.connectedBrowser.reading")
  if (state === "paused") return title + " · " + t("studio.core.goalStatusPaused")
  return state === "failed" ? title + " · " + t("studio.connectedBrowser.refused") : title
}

type ConnectedBrowserProps = ChosenProfileOwner & { open: boolean; close: () => void; busy: boolean }
export function CodevalancheConnectedBrowser({ tenantId, userId, workspaceId, conversationId, open, close, busy }: ConnectedBrowserProps) {
  const control = connectedBrowserControl()
  const [inventory, inventoryChanged] = useState<ConnectedBrowserReply>()
  const [active, changed] = useState<ConnectedBrowserSession | null>(null)
  const [error, failed] = useState<CodevalancheStudioLocaleKey>()
  const [operation, begin] = useState<"start" | "stop" | "install" | "uninstall" | null>(null)
  const working = operation !== null
  const [folder, installed] = useState<string>()
  const [task, rename] = useState("")
  // What the last access did stays visible after it ends, until the person closes the note.
  const [past, remember] = useState<{ phase: "none" | "current" | "ended"; steps: ConnectedBrowserStep[] }>({ phase: "none", steps: [] })
  const ended = past.phase === "ended"
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const revision = useRef(0)
  const stopping = useRef(false)
  const imageId = useRef<string | null>(null)
  const current = active?.session
  useEffect(() => {
    if (!control || !conversationId) return
    const chat = { subject: { tenantId, userId }, workspaceId, conversationId }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      const expected = revision.current
      try {
        const response = await control!({ op: "status", ...chat, imageId: imageId.current })
        if (cancelled || expected !== revision.current) return
        if (!response.ok) throw Error()
        const next = response.active
        if (next) {
          remember({ phase: "current", steps: next.steps })
          imageId.current = next.imageId
          changed(previous => next.imageId && previous?.imageId === next.imageId ?
            { ...next, image: previous.image } : next)
        } else if (current) {
          imageId.current = null
          remember(previous => ({ ...previous, phase: "ended" }))
          changed(null)
        }
      } catch {
        if (!cancelled && current) failed("studio.connectedBrowser.failed")
      } finally {
        if (!cancelled && current) timer = setTimeout(read, 700)
      }
    }
    void read()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [control, tenantId, userId, workspaceId, conversationId, current])

  useEffect(() => {
    if (!control || !open) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function inspect() {
      try {
        const snapshot = await control!({ op: "inspect" })
        if (!cancelled) {
          if (!snapshot.ok) failed(diagnosis(snapshot.error))
          else inventoryChanged(snapshot)
        }
      } catch {
        if (!cancelled) failed("studio.connectedBrowser.failed")
      } finally {
        if (!cancelled) timer = setTimeout(inspect, 2200)
      }
    }
    void inspect()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [control, open])

  async function act(op: "start" | "stop" | "install" | "uninstall", value: string) {
    if (!control || (op !== "stop" && working) || stopping.current) return
    // Start and Stop appear only in a saved conversation; the app refuses an empty id.
    const chat = { subject: { tenantId, userId }, workspaceId, conversationId: conversationId ?? "" }
    const expected = ++revision.current
    stopping.current = op === "stop"
    begin(op)
    failed(undefined)
    try {
      const result = await control(op === "start" ? { op, ...chat, profile: value, task: task.trim() }
        : op === "stop" ? { op, ...chat, session: value } : { op, browser: value })
      if (!mounted.current || revision.current !== expected) {
        if (op === "start" && result.active) {
          await control({ op: "stop", ...chat, session: result.active.session })
        }
        return
      }
      if (!result.ok) { failed(op === "stop" ? "studio.connectedBrowser.stopFailed" : diagnosis(result.error)); return }
      if (op === "start" || op === "stop") {
        imageId.current = null
        changed(result.active ?? null)
        remember(op === "start" ? { phase: "current", steps: result.active?.steps ?? [] } : { phase: "ended", steps: active?.steps ?? [] })
        close()
      } else {
        installed(result.path)
        inventoryChanged(await control({ op: "inspect" }))
      }
    } catch {
      failed(op === "stop" ? "studio.connectedBrowser.stopFailed" : "studio.connectedBrowser.failed")
    } finally {
      if (revision.current === expected) { begin(null); stopping.current = false }
    }
  }

  if (!control) return null
  const history = active?.steps ?? past.steps
  const latest = history.at(-1)
  const stop = active && <Button type="button" variant="destructive" size="xs" onClick={() => void act("stop", active.session)}>
    {t("studio.core.runningStop")}</Button>
  const status = active?.login ? t("studio.connectedBrowser.takeOver") : active?.pending ? t("studio.connectedBrowser.pending") :
    latest ? summary(latest) : t("studio.connectedBrowser.armed")
  return <>
    {active || ended || (error && !open) ? <div data-testid="connected-browser-state"
      className="mb-2 flex min-w-0 items-center gap-2 rounded-cv-control border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-platform-caption">
      <Globe className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-accent)]"/>
      <div className="min-w-0 flex-1">
        <div role="status">{active ? status : ended ? t("studio.connectedBrowser.stopped") : null}</div>
        {error && !open && <span role="alert">{t(error)}</span>}
        {history.length > (active ? 1 : 0) || active?.image ? <details>
          <summary className="cursor-pointer text-[var(--cv-fg-muted)]">{t("studio.steps.kind.browser")} · {history.length}</summary>
          <ol className="max-h-32 list-decimal overflow-y-auto ps-5">
            {history.map((step, index) => <li key={index}>{summary(step)}</li>)}
          </ol>
          {(active?.image?.mimeType === "image/jpeg" || active?.image?.mimeType === "image/png") && <img className="max-h-48 max-w-full object-contain"
            alt={t("studio.connectedBrowser.screenshot")} src={"data:" + active.image.mimeType + ";base64," + active.image.dataBase64}/>}
        </details> : null}
      </div>
      {stop || <Button variant="ghost" size="xs" type="button" onClick={() => { remember(previous => ({ ...previous, phase: "none" })); failed(undefined) }}>
        {t("studio.core.close")}</Button>}
    </div> : null}
    <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
      <DialogContent className="max-h-(--ui-tall-dialog-max-height) overflow-y-auto" data-testid="connected-browser-picker">
        <DialogHeader>
          <DialogTitle>{t("studio.connectedBrowser.title")}</DialogTitle>
          <DialogDescription>{t("studio.connectedBrowser.lead")}</DialogDescription>
        </DialogHeader>
        {active ? <div className="flex items-center justify-between gap-3"><span>{status}</span>{stop}</div> :
          !conversationId ? <p>{t("studio.connectedBrowser.draft")}</p> :
          busy ? <p>{t("studio.connectedBrowser.running")}</p> :
          inventory?.profiles?.length ? <div className="grid gap-3">
            <label className="grid gap-1 text-platform-caption">{t("studio.connectedBrowser.name")}
              <Input value={task} maxLength={40} onChange={event => rename(event.target.value)} />
            </label>
            {inventory.profiles.map(p => <div key={p.profile} className="flex flex-wrap items-center justify-between gap-2">
              <div><strong>{brands[p.browser]}</strong><div className="text-platform-caption text-[var(--cv-fg-muted)]">
                {t("studio.connectedBrowser.profile", { id: p.profile.slice(0, 8) })}</div></div>
              <Button type="button" size="sm" disabled={working} onClick={() => void act("start", p.profile)}>{t("studio.connectedBrowser.use")}</Button>
            </div>)}
          </div> : inventory ? <p className="text-platform-caption">{t("studio.connectedBrowser.missing")}</p> : null}
        {!inventory && !error && <p role="status">{t("studio.connectedBrowser.checking")}</p>}
        {inventory?.browsers?.map(item => <div key={item.browser}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cv-border-subtle)] pt-3">
          <div>{brands[item.browser]}<div className="text-platform-caption text-[var(--cv-fg-muted)]">
            {item.diagnostic ? t(diagnosis(item.diagnostic)) : item.installed ? t("studio.connectedBrowser.registered")
              : !item.detected ? t("studio.connectedBrowser.notDetected") : null}
          </div></div>
          <div className="flex flex-wrap gap-1">
            {item.installed && <Button type="button" variant="ghost" size="xs" disabled={working || !!active}
              onClick={() => void act("uninstall", item.browser)}>{t("studio.connectedBrowser.remove")}</Button>}
            <Button type="button" variant="outline" size="xs" disabled={working || !!active || !item.detected || item.diagnostic === "browser_host_conflict"}
              onClick={() => void act("install", item.browser)}>{t("studio.connectedBrowser.add")}</Button>
          </div>
        </div>)}
        {folder && <div className="grid gap-2 text-platform-caption"><p>{t("studio.connectedBrowser.enable")}</p>
          <code className="select-all break-all">{folder}</code></div>}
        {error && <p role="alert">{t(error)}</p>}
      </DialogContent>
    </Dialog>
  </>
}

type ConnectedBrowserComposer = {
  composerDraftStorageSubject?: { tenantId: string; userId: string } | null; selectedWorkspace?: { id: string } | null; conversationId?: string | null
  isRunningAgent?: boolean; isSubmittingPrompt?: boolean; queuedPrompts: readonly unknown[]
}
const ConnectBrowser = createContext<(() => void) | undefined>(undefined)
/** The "+" menu's action. Absent where the composer cannot offer the person's own browser. */
export const useConnectBrowser = () => useContext(ConnectBrowser)

/** Surrounds the Studio composer: the panel above it and the "+" menu's action, for one conversation at a time. */
export function ConnectedBrowserEntry({ input, isDraft, harnessId, children }: {
  input: ConnectedBrowserComposer; isDraft: boolean; harnessId: string | null; children: ReactNode
}) {
  const { composerDraftStorageSubject: owner, conversationId } = input
  const workspaceId = input.selectedWorkspace?.id
  const coordinatorRole = useCodevalancheStudioCoordinatorConversationRole({ conversationId, workspaceId })
  const [picker, showPicker] = useState<string | null>(null)
  const scope = !coordinatorRole && owner && workspaceId && connectedBrowserControl()
    ? JSON.stringify([owner.tenantId, owner.userId, workspaceId, conversationId]) : null
  const supported = ["codex", "claude-code", "gemini", "gemini-cli"].includes(harnessId ?? "")
  return <ConnectBrowser.Provider value={scope && supported ? () => showPicker(scope) : undefined}>
    {scope && owner && workspaceId ? <CodevalancheStudioPanelBoundary name="connected-browser" resetKey={scope}>
      <div className={CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS + " shrink-0 empty:hidden"}>
        <CodevalancheConnectedBrowser key={scope} open={picker === scope} close={() => showPicker(null)} tenantId={owner.tenantId}
          userId={owner.userId} workspaceId={workspaceId} conversationId={isDraft ? null : conversationId ?? null}
          busy={!!(input.isRunningAgent || input.isSubmittingPrompt || input.queuedPrompts.length)} />
      </div>
    </CodevalancheStudioPanelBoundary> : null}
    {children}
  </ConnectBrowser.Provider>
}
