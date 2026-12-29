"use client"
import { readPageDraftReceipt, readPageEditReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import { useMemo, useEffect, useRef, useState, type RefObject } from "react"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import { registerOpenPage, type OpenArtifact } from "@/lib/desktop/codevalancheOpenPage.ts"
import type { BoardFrame } from "@/lib/desktop/codevalanchePageLayout"
import type { PageChange, PageIndex } from "@/lib/desktop/codevalanchePageEdits"
import { isCodevalanchePageSource } from "@/lib/desktop/codevalancheDesktopPageFrame"
import { newPageRequestId } from "@/lib/desktop/codevalanchePageRequestId.ts"
import type { PageFrameControl } from "./CodevalancheStudioPageFrame"
import type { PageDocument } from "./codevalancheStudioPublishedPages"

export type PageEditDraft = { doc: PageDocument; source: () => string }
export type PageEditPorts = {
  onDraft?: (draft: PageEditDraft | null) => void
  onSaved?: (version: number) => void
  onFrameSource?: (source:string) => void
  conversationId?: string | null
  pick?: { selector: string; quote: string | null; elementText: string | null } | null
  conflict?: boolean
}
type Model = { index: PageIndex; api: typeof import("@/lib/desktop/codevalanchePageEdits") }
type Step = { base?: string; changes: PageChange[]; key: string; at: number }
const empty = (): Step => ({ changes: [], key: "", at: 0 })

export function useCodevalanchePageEdits({ workspaceId, doc, active, control, onFrameSource, conversationId, pick, onDraft, onSaved, conflict }: PageEditPorts & {
  workspaceId: string; doc: PageDocument; active: boolean; control: RefObject<PageFrameControl | null>
}) {
  const [initial, setModel] = useState<Model>()
  const [history, setHistory] = useState(() => ({ past: [] as Step[], current: empty(), future: [] as Step[] }))
  const [error, setErrorKey] = useState<ReturnType<typeof pageFailureKey> | null>(null)
  const [operation, setOperation] = useState<"idle" | "copying" | "saving">("idle")
  const [copiedStep, setCopiedStep] = useState<Step | null>(null)
  const request = useRef<{ source: string; id: string } | null>(null)
  const locked = useRef(false)
  const { current, past, future } = history
  const changes = current.changes
  const model = useMemo(()=>current.base && initial ? {api:initial.api,index:initial.api.indexEditablePage(current.base)} : initial,[current.base,initial])
  useEffect(()=>{ onFrameSource?.(current.base ?? doc.source) },[current.base,doc.source,onFrameSource])
  const [draftState, setDraftState] = useState<"local" | "synced" | "retired">(doc.recovered ? "synced" : "local")
  const retired = draftState === "retired"
  // The step whose source the project confirmed as this page's draft.
  const [stored, setStored] = useState<Pick<Step, "base" | "changes">>(current)
  const dirty = !!current.base || changes.length > 0 || (!!doc.recovered && !retired)
  const session = useRef(doc.recovered?.requestId)
  const queue = useRef(Promise.resolve())
  const pending = useRef<Promise<number> | null>(null)
  const promoted = useRef(0)
  const changed = useRef(false)
  const latest = useRef<() => Promise<OpenArtifact>>(null)
  const materialize = () => model && changes.length ? model.api.editedPageSource(model.index,changes) : current.base ?? doc.source

  function checkpoint(source: string) {
    if (source && !isCodevalanchePageSource(source)) throw Error()
    const requestId = session.current ??= newPageRequestId()
    const next = queue.current.catch(() => {}).then(async () => {
      const response = await postStudioPage({action:"savePageDraft", expectedWorkspaceId:workspaceId,
        pageId:doc.pageId,version:doc.version,requestId,source})
      if (!readPageDraftReceipt(await pageResult(response), workspaceId, doc.pageId, doc.version, response.status)) throw Error()
    })
    queue.current = next
    return next
  }

  useEffect(() => {
    if (retired || (!dirty && !changed.current) || (doc.recovered && !current.base && !changes.length && !changed.current)) return
    changed.current = true
    let cancelled = false
    setDraftState("local")
    const timer = setTimeout(async () => {
      if (locked.current || promoted.current) return
      try {
        await checkpoint(dirty ? materialize() : "")
        if (!cancelled) { setStored({ base: current.base, changes }); setDraftState("synced") }
      } catch (cause) { if (!cancelled) setErrorKey(pageFailureKey(cause, "studio.artifacts.saveFailure")) }
    }, dirty ? 160 : 0)
    return () => { cancelled = true; clearTimeout(timer) }
  },[current.base,changes,dirty,retired])

  latest.current = async () => {
    const version = promoted.current || await (pending.current ?? (dirty ? save() : Promise.resolve(doc.version)))
    if (!version) throw Error()
    return { pageId: doc.pageId, version, manualEdits: dirty || version > doc.version ||
      doc.versions.some(v=> v.version === version && v.by?.kind === "person"),
      ...(pick ? {selection:{selector:pick.selector.slice(0,200), text:(pick.quote || pick.elementText || "").slice(0,160)}} : {}) }
  }
  useEffect(() => {
    if (conversationId) return registerOpenPage(workspaceId,conversationId,()=>latest.current!())
  },[workspaceId,conversationId])
  useEffect(() => () => {
    if (changed.current || doc.recovered) void latest.current?.().catch(()=>{})
  },[])

  useEffect(() => {
    if (!active || model) return
    let cancelled = false
    import("@/lib/desktop/codevalanchePageEdits").then(api => {
      if (!cancelled) setModel({ api, index: api.indexEditablePage(doc.source) })
    }).catch(() => { if (!cancelled) setErrorKey("studio.artifacts.unsupportedEdit") })
    return () => { cancelled = true }
  }, [active, doc.source, model])

  useEffect(() => {
    if (model) control.current?.preview(model.api.previewChanges(changes))
    onDraft?.(dirty ? { doc, source: materialize } : null)
    setCopiedStep(null)
  }, [changes, model, control, onDraft, doc, dirty])

  function change(selector: string, key: string, value: string) {
    if (locked.current || !model?.index.targets.has(selector)) return
    setErrorKey(null)
    setHistory(history => {
      const { past, current } = history
      const known = current.changes.find(ch => ch.selector === selector)
      const row = known ?? { selector }
      const updated: PageChange = key === "text" || key === "value" ? { ...row, [key]: value }
        : { ...row, styles: { ...row.styles, [key]: value } }
      if (key === "font-family" && updated.styles) {
        if (value === model.api.fontOptions[0]) {
          delete updated.styles["font-family"]
          delete updated.styles["--page-font"]
        } else if (selector === "html") {
          // Authored pages often set their own body font from this variable.
          updated.styles["--page-font"] = value
        }
      }
      const target = model.index.targets.get(selector)
      if (updated.text === target?.text) delete updated.text
      if (updated.value === target?.field?.value) delete updated.value
      const changes = current.changes.filter(ch => ch.selector !== selector)
      const edited = !!(updated.layout || updated.text !== undefined || updated.value !== undefined || Object.keys(updated.styles ?? {}).length)
      // Leaving a text as it was is not an edit: nothing to undo, save or discard.
      if (known ? edited && JSON.stringify(known) === JSON.stringify(updated) : !edited) return history
      if (edited) changes.push(updated)
      const at = Date.now(), id = selector + "/" + key
      const merge = current.key === id && at - current.at < 550
      return { past: merge ? past : [...past.slice(-49), current], current: { base:current.base, changes, key: id, at }, future: [] }
    })
  }

  function arrange(frames: BoardFrame[], preview = false) {
    const board = model?.index.board
    if (locked.current || !model || !board) return
    const next = model.api.applyLayout(board, changes, frames)
    if (preview) { control.current?.preview(model.api.previewChanges(next)); return }
    setErrorKey(null)
    setHistory(({ past, current }) => ({
      past: [...past.slice(-49), current], current: { base:current.base, changes: next, key: "", at: Date.now() }, future: [],
    }))
  }

  function restructure(selector:string, action:import("@/lib/desktop/codevalanchePageEdits").ElementAction) {
    if (locked.current || !model) return false
    try {
      const base = model.api.restructure(materialize(),selector,action)
      setHistory({past:[...past.slice(-49),current],current:{...empty(),base},future:[]})
      return true
    } catch { setErrorKey("studio.artifacts.unsupportedEdit"); return false }
  }

  function move(back: boolean) {
    if (locked.current) return
    setErrorKey(null)
    setHistory(({ past, current, future }) => {
      const next = back ? past.at(-1) : future[0]
      if (!next) return { past, current, future }
      return { past: back ? past.slice(0, -1) : [...past, current], current: { ...next, key: "" }, future: back ? [current, ...future] : future.slice(1) }
    })
  }

  async function discard() {
    if (locked.current) return
    setErrorKey(null)
    locked.current = true
    try { if (session.current) await checkpoint("") }
    catch (cause) { setErrorKey(pageFailureKey(cause, "studio.artifacts.saveFailure")); return }
    finally { locked.current = false }
    request.current = null
    changed.current = false
    if (doc.recovered) { setDraftState("retired"); onSaved?.(doc.version) }
    setHistory({ past: [], current: empty(), future: [] })
    control.current?.preview([])
    onDraft?.(null)
  }

  function save(copyOnly = false): Promise<number> {
    if (pending.current) return pending.current
    if (locked.current || !dirty) return Promise.resolve(0)
    const result = commit(copyOnly).then(v => v ?? 0)
    if (!copyOnly) pending.current = result.finally(()=>{pending.current = null})
    return pending.current ?? result
  }

  async function commit(copyOnly: boolean) {
    locked.current = true
    setOperation(copyOnly ? "copying" : "saving")
    try {
      const source = materialize()
      if (copyOnly) { await navigator.clipboard.writeText(source); setCopiedStep(current); return }
      if (!isCodevalanchePageSource(source)) throw Error()
      await checkpoint(source)
      if (source !== request.current?.source) request.current = { source, id: newPageRequestId() }
      const response = await postStudioPage({ action: "editPageVersion", expectedWorkspaceId: workspaceId, pageId: doc.pageId,
        version: doc.version, requestId: request.current.id, source }, { timeoutMs: 45_000 })
      const receipt = readPageEditReceipt(await pageResult(response, "editPageVersion"), workspaceId, doc.pageId, doc.version)
      if (!receipt) throw Error()
      setErrorKey(null)
      setHistory({ past: [], current: empty(), future: [] })
      onDraft?.(null)
      promoted.current = receipt.version
      changed.current = false
      setDraftState("retired")
      onSaved?.(receipt.version)
      return receipt.version
    } catch (cause) { setErrorKey(pageFailureKey(cause, "studio.artifacts.saveFailure")) }
    finally { locked.current = false; setOperation("idle") }
  }
  return { model, changes, change, restructure, arrange, move, discard, save, dirty,
    saving: operation !== "idle", synced: draftState === "synced" && stored.base === current.base && stored.changes === changes, copied: copiedStep === current,
    undo: !!past.length, redo: !!future.length,
    error: conflict && dirty ? "studio.artifacts.conflict" as const : error }
}
