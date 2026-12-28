import { useContext, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { EmptyState } from "@/components/ui/screen-states"
import { Textarea } from "@/components/ui/textarea"
import type { MixHistory } from "../../../../lib/desktop/video/model.ts"
import { affected, continuityBrief, direction, emptyDirection, readContinuity, setScene, type SceneDirection } from "./direction.ts"
import { layers, place, reviewSteps } from "./layerState.ts"
import { MixProject } from "./modelChoice.ts"
import { useProjectReply } from "./useProjectReply.ts"
import { clock } from "./player.ts"
import { Glyph, inUnit, type Words } from "./ui.tsx"
import "./director.css"

type DirectorProps = {
  h: MixHistory; index: number; disabled: boolean; visible: boolean; l: Words
  seek: (time: number) => void; change: (next: MixHistory, label: string) => void
}
type ContinuityRequest = { history: MixHistory; focus: string; previous?: string; text: string }

export function Director({ h, index, disabled, visible, l, seek, change }: DirectorProps) {
  const project = useContext(MixProject)
  const [request, stage] = useState<ContinuityRequest | null>(null)
  const [body, show] = useState<"closed" | "open">("closed")
  const open = body === "open"
  const [excluded, exclude] = useState<string[]>([])
  const group = useRef<{ base: MixHistory; last: MixHistory; field: string } | null>(null)
  const m = h.present, id = m.segments[index].id
  const story = direction.get(m) ?? emptyDirection
  const note = story.notes.find(n => n.id === id) ?? { id, text: "", links: [] }
  const impact = useMemo(() => affected(m, story, id), [m, story, id])
  const prompt = useMemo(() => open && project ? continuityBrief(m, story, id) : "", [m, story, id, open, project])
  const turn = useProjectReply(project, request?.history === h ? request : null)
  // The host keys the editor by conversation scope. A tool switch can unmount
  // its fields, but must keep the original request in this editor.
  const waiting = request?.history === h && request.focus === id
  const response = useMemo(() => {
    if (!waiting || !turn || !request || request.previous === turn.id ||
        (turn.question !== request.text && !turn.question.endsWith("\n\n" + request.text))) return
    try { return readContinuity(turn.answer, m, id) }
    catch { return null }
  }, [waiting, request, turn, m, id])
  if (!visible) return null
  const suggestions = [...response?.keys() ?? []].filter(key => !note.links.includes(key))
  const selected = suggestions.filter(key => !excluded.includes(key))
  const label = l("mix.revision.director") + " · " + l("mix.workbench.section") + " " + (index + 1)

  // Publish every keystroke for close/save, but keep a single undo point until blur.
  function update(data: SceneDirection, field?: string, suggested = false) {
    if (disabled) return
    const base = field && group.current?.field === field && group.current.last === h ? group.current.base : h
    const next = place(base, layers(m), label, m)
    next.revision = h.revision + 1
    direction.set(next.present, data)
    if (suggested) reviewSteps.set(next.present, { kind: "apply", id: crypto.randomUUID() })
    group.current = field ? { base, last: next, field } : null
    change(next, label)
  }
  function link(links: string[], suggested = false) { update(setScene(m, story, { ...note, links }), undefined, suggested) }
  const starts: number[] = []
  let t = 0
  for (const p of m.segments) { starts.push(t); t += p.endMs - p.startMs }
  return <details className="mix-director" open={open} data-testid="mix-director"
    onToggle={event => show(event.currentTarget.open ? "open" : "closed")}>
    <summary>{l("mix.revision.director")} <bdi dir="ltr">{index + 1} / {m.segments.length}</bdi></summary>
    {open && <div className="mix-direction">
      <label>{l("mix.workbench.section")} {index + 1} · {l("mix.assistant.request")}
        <Textarea variant="bare" rows={2} maxLength={280} disabled={disabled} data-testid="mix-note" dir="auto"
          value={note.text} onBlur={() => { group.current = null }} onChange={event => {
            update(setScene(m, story, { ...note, text: event.currentTarget.value }), id)
          }}/>
      </label>
      <strong>{l("mix.revision.affected")} · {impact.shots.length} / {m.segments.length} · {inUnit(l, impact.ms / 1000, "second", 3, 0)}</strong>
      <div className="mix-direction-list">
        {m.segments.map((p, i) => {
          const own = p.id === id, linked = note.links.includes(p.id), included = impact.shots.includes(p)
          const text = story.notes.find(n => n.id === p.id)?.text
          return <div key={p.id} data-included={included}>
            <Checkbox disabled={own || disabled || (included && !linked)} checked={included}
              data-testid={"mix-link-" + i} aria-label={l("mix.revision.affected") + " · " + (i + 1)}
              onChange={() => link(linked ? note.links.filter(key => key !== p.id) : [...note.links, p.id])}/>
            <Button type="button" variant="native" size="unstyled" aria-pressed={own} disabled={disabled}
              data-testid={"mix-scene-" + i} onClick={() => seek(starts[i])}>
              <bdi dir="ltr">{i + 1} · {clock(starts[i])}</bdi><bdi title={text}>{text}</bdi>
            </Button>
          </div>
        })}
      </div>
      {project && <details>
        <summary>{l("mix.workbench.agent")} · {l("mix.assistant.exactText")}</summary>
        <Textarea variant="bare" dir="ltr" rows={4} readOnly aria-label={l("mix.assistant.exactText")} value={prompt}/>
        <Button type="button" variant="native" size="unstyled" data-testid="mix-review-draft"
          disabled={disabled || !note.text.trim() || (waiting && response === undefined)} onClick={() => {
            exclude([])
            stage({ history: h, focus: id, previous: turn?.id, text: prompt })
            project.add(prompt)
          }}><Glyph name="agent"/>{project.label}</Button>
        {waiting && response === undefined && <Button type="button" variant="native" size="unstyled"
          onClick={() => stage(null)}>{l("mix.recent.cancel")}</Button>}
        <small>{project.draftHint}</small>
      </details>}
      {response === null && <small role="alert">{l("mix.assistant.invalidPlan")}</small>}
      {response && (suggestions.length ? <>
        {suggestions.map(key => <label key={key} className="mix-direction-suggestion">
          <Checkbox checked={!excluded.includes(key)} disabled={disabled} onChange={e =>
            exclude(e.currentTarget.checked ? excluded.filter(k => k !== key) : [...excluded, key])}/>
          <bdi>{m.segments.findIndex(p => p.id === key) + 1} · {response.get(key)}</bdi>
        </label>)}
        <Button type="button" variant="native" size="unstyled" disabled={!selected.length || disabled}
          data-testid="mix-review-apply" onClick={() => link([...note.links, ...selected], true)}>{l("mix.assistant.applySelected")}</Button>
      </> : <EmptyState variant="inline" role="status" message={l("mix.assistant.noEdits")} />)}
    </div>}
  </details>
}
