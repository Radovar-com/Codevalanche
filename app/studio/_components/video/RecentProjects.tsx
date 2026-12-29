"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { Film, Pencil, Trash2 } from "../../../../components/ui/icons/definitions"
import { localId, PartialList } from "./layerProjects.ts"
import type { MixLibrary, MixRecent } from "./storage.ts"
import type { Words } from "./ui.tsx"
import "./recentProjects.css"

type RecentProjectsProps = { store: MixLibrary, l: Words, onOpen: (id: string) => void, failed?: {id:string, reason:string} }
type RecentAction = { project: MixRecent, kind: "rename" | "delete" }
type RecentIssue = "mix.recent.readFailed" | "mix.recent.changeFailed" | "mix.recent.conflict"

export function RecentProjects({ store, l, onOpen, failed }: RecentProjectsProps) {
  const title = useId()
  const [list, setList] = useState<{ store: MixLibrary, items: MixRecent[] }>()
  const [reload, refresh] = useState(0)
  const [issue, setIssue] = useState<RecentIssue>()
  const [action, edit] = useState<RecentAction>()
  const [name, rename] = useState("")
  const [request, setRequest] = useState<"idle" | "sent">("idle")
  const busy = request === "sent"
  const operation = useRef<AbortController | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setIssue(undefined)
    setRequest("idle")
    edit(undefined)
    void store.list(signal).then(items => {
      if (!signal.aborted) setList({ store, items })
    }, error => {
      if (signal.aborted) return
      if (error instanceof PartialList) setList({ store, items: error.items })
      setIssue("mix.recent.readFailed")
    })
    return () => {
      controller.abort()
      operation.current?.abort()
      operation.current = null
    }
  }, [store, reload])

  const items = list?.store === store ? list.items : []
  // A list read only in part still opens. After a refused change it may be out of date, so it waits for a reload.
  const stale = !!issue && issue !== "mix.recent.readFailed"
  const error = useRef<HTMLParagraphElement>(null)
  const restored = useRef(false)
  const ready = list?.store === store || !!issue
  useLayoutEffect(() => {
    const node = error.current
    if (!ready || !node || restored.current) return
    restored.current = true
    if (document.activeElement?.matches("button, input, textarea, select, a[href]")) return
    node.focus({preventScroll:true})
    node.parentElement?.scrollIntoView({block:"nearest"})
  }, [ready, failed?.id])
  if (!items.length && !issue && !(ready && failed)) return null
  const warning = failed && <p className="cvcut-notice" role="alert" tabIndex={-1} ref={error}>{failed.reason}</p>

  function cancel() {
    edit(undefined)
    trigger.current?.focus()
  }

  async function confirm() {
    if (!action || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    const { project, kind } = action
    const { signal } = controller
    setRequest("sent")
    try {
      const updated = kind === "rename" ? await store.rename(project.id, project.revision, name.trim(), signal) : null
      if (kind === "delete") await store.remove(project.id, project.revision, signal)
      if (signal.aborted) return
      const rest = items.filter(item => item.id !== project.id)
      setList({ store, items: updated ? [updated, ...rest] : rest })
      edit(undefined)
    } catch (error) {
      if (signal.aborted) return
      edit(undefined)
      setIssue(error instanceof Error && error.message === "mix_project_conflict"
        ? "mix.recent.conflict" : "mix.recent.changeFailed")
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setRequest("idle")
      }
    }
  }

  const date = new Intl.DateTimeFormat(l.formatLocale, { dateStyle: "medium", timeStyle: "short" })
  return <section className="cvcut-recent" aria-labelledby={title} aria-busy={busy}>
    <h3 id={title}>{l("mix.recent.heading")}</h3>
    {issue && <div className="cvcut-row" role="alert">
      <span>{issue === "mix.recent.readFailed" ? l("mix.recent.readFailed")
        : issue === "mix.recent.conflict" ? l("mix.recent.conflict") : l("mix.recent.changeFailed")}</span>
      <Button variant="native" size="unstyled" type="button" onClick={() => refresh(n => n + 1)}>
        {issue === "mix.recent.readFailed" ? l("mix.recent.retry") : l("mix.recent.reload")}
      </Button>
    </div>}
    {failed && !items.some(item=>item.id===failed.id) && warning}
    {items.map(item => <div key={item.id} className="cvcut-recent-entry">
      {item.id===failed?.id && warning}
      <div className="cvcut-row">
        <Button variant="native" size="unstyled" type="button" className="cvcut-recent-open" data-testid="clip-recent"
          disabled={!!action || stale} onClick={() => onOpen(item.id)} title={item.name}>
          <Film size="md"/><bdi>{item.name}</bdi>
          <small>{[localId(item.id)&&l("mix.layers.local"),date.format(item.updatedAt)].filter(Boolean).join(" · ")}</small>
        </Button>
        {(["rename", "delete"] as const).map(kind => {
          const label = kind === "rename" ? l("mix.recent.rename") : l("mix.recent.delete")
          return <Button variant="native" size="unstyled" key={kind} type="button" data-testid={"clip-recent-" + kind}
            aria-label={label + " · " + item.name} title={label} disabled={busy || stale}
            onClick={event => {
              trigger.current = event.currentTarget
              rename(item.name)
              edit({ project: item, kind })
            }}>
            {kind === "rename" ? <Pencil size="md"/> : <Trash2 size="md"/>}
          </Button>
        })}
      </div>
      {action?.project.id === item.id && <form className="cvcut-row" key={action.kind}
        onSubmit={event => { event.preventDefault(); void confirm() }}
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); if (!busy) cancel() }
        }}>
        {action.kind === "rename"
          ? <Input variant="bare" autoFocus type="text" data-testid="clip-recent-name" aria-label={l("mix.recent.name")}
              maxLength={256} value={name} disabled={busy} onFocus={event => event.currentTarget.select()}
              onChange={event => rename(event.currentTarget.value)}/>
          : <span>{l("mix.recent.confirmDelete")}</span>}
        <Button variant="native" size="unstyled" type="button" data-testid="clip-recent-cancel" autoFocus={action.kind === "delete"}
          disabled={busy} onClick={cancel}>{l("mix.recent.cancel")}</Button>
        <Button variant="native" size="unstyled" type="submit" data-testid="clip-recent-confirm" className={action.kind === "delete" ? "danger" : "primary"}
          disabled={busy || (action.kind === "rename" && (!name.trim() || name.trim() === item.name))}>
          {action.kind === "delete" ? l("mix.recent.delete") : l("mix.recent.rename")}
        </Button>
      </form>}
    </div>)}
  </section>
}
