"use client"

import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { ProjectsMemoryFile } from "@/lib/codevalanche/workspace/workspaceProjectsMemory"
import { documentWithNotes, indexAfterMove, proposeMemoryMove } from "@/lib/projects/codevalancheMemoryMove"
import { readCodevalancheProjectsErrorMessageKey, type ProjectsErrorMessageKey } from "@/lib/projects/codevalancheProjectsErrors"
import { fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"

/**
 * F08: long notes of the index go to documents by theme, only as the owner approved them here: each note, the line that
 * stays (theirs to change) and where the rest goes. First a copy of the index as it was, then the documents, the index
 * last, so whatever stops it in between loses no word and it can be pressed again.
 */
export function CodevalancheStudioMemoryMove({ workspaceId, conversationId, index, onMoved }: { workspaceId: string; conversationId: string; index: ProjectsMemoryFile; onMoved(): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const notes = useMemo(() => proposeMemoryMove(index.content), [index.content])
  const [dialog, setDialog] = useState<"closed" | "open">("closed"), [work, setWork] = useState<"idle" | "busy">("idle"), [error, setError] = useState<ProjectsErrorMessageKey | null>(null)
  const [left, setLeft] = useState<ReadonlySet<number>>(new Set()), [lines, setLines] = useState<Readonly<Record<number, string>>>({})
  if (!notes.length) return null
  const chosen = notes.filter(note => !left.has(note.from)).map(note => ({ ...note, short: lines[note.from]?.trim() || note.short }))
  const read = (name: string) => fetchCodevalancheStudioProjectsView<ProjectsMemoryFile | null>(workspaceId, "memory_file", { name, conversationId })
  const save = (name: string, content: string, expectedVersion: string) =>
    requestCodevalancheStudioProjectsAction(workspaceId, { action: "memory_file", conversationId, name, content, expectedVersion })
  const move = async () => {
    if (work === "busy" || !chosen.length) return
    setWork("busy"); setError(null)
    try {
      // Named by its content: the same index is copied once, however often this is tried.
      const copy = `index-${index.version.slice(0, 12)}.md`
      if (!await read(copy)) await save(copy, index.content, "absent")
      for (const name of new Set(chosen.map(note => note.file))) {
        const there = await read(name), next = documentWithNotes(there?.content ?? null, chosen.filter(note => note.file === name))
        if (next !== there?.content) await save(name, next, there?.version ?? "absent")
      }
      await save(index.name, indexAfterMove(index.content, chosen), index.version)
      setDialog("closed"); onMoved()
    } catch (failure) { setError(readCodevalancheProjectsErrorMessageKey(failure)) } finally { setWork("idle") }
  }
  return <>
    <Button type="button" variant="outline" size="sm" className="self-start" data-testid="memory-move" onClick={() => { setError(null); setLeft(new Set()); setLines({}); setDialog("open") }}>{t("studio.coordinator.memoryMove.action")}</Button>
    <ConfirmDialog open={dialog === "open"} onOpenChange={next => setDialog(next ? "open" : "closed")} testId="memory-move-dialog" destructive={false} title={t("studio.coordinator.memoryMove.title")}
      description={t("studio.coordinator.memoryMove.detail")} confirmLabel={t("studio.coordinator.memoryMove.confirm")} isPending={work === "busy"} error={error ? t(error) : null}
      contentClassName="max-h-(--ui-tall-dialog-max-height) overflow-y-auto" onConfirm={() => void move()}>
      <ul className="grid min-w-0 gap-4 text-platform-label">{notes.map(note => <li key={note.from} data-testid="memory-move-note" className="grid min-w-0 gap-2 border-t border-[var(--cv-border-subtle)] pt-3">
        <label className="flex min-h-8 min-w-0 items-center gap-2"><Checkbox checked={!left.has(note.from)}
          onChange={() => { if (work !== "busy") setLeft(now => { const next = new Set(now); if (!next.delete(note.from)) next.add(note.from); return next }) }} />
          <span className="min-w-0 truncate">{t("studio.coordinator.memoryMove.goesTo", { file: note.file })}</span></label>
        <p dir="auto" className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-cv-panel bg-[var(--cv-surface-raised)] p-2 text-[var(--cv-fg-secondary)]">{note.text}</p>
        {left.has(note.from) ? null : <label className="grid gap-1">{t("studio.coordinator.memoryMove.stays")}
          <Input dir="auto" value={lines[note.from] ?? note.short} readOnly={work === "busy"} onChange={event => setLines(now => ({ ...now, [note.from]: event.target.value }))} /></label>}
      </li>)}</ul>
    </ConfirmDialog>
  </>
}
