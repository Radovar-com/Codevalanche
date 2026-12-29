"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { ChevronDown } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { CHAT_META_NAME_CLASS } from "@/lib/ui/conversation-styles"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { readUndoChoices, type UndoChoices, type UndoSelection } from "./agentTurnJournalClient.ts"

const PAGE_SIZE = 40

function splitPath(path: string) {
  const pos = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  return { name: path.slice(pos + 1), directory: path.slice(0, pos + 1) }
}

function SelectionPath({ path, from }: { path: string; from?: string }) {
  const next = splitPath(path)
  const previous = from ? splitPath(from) : null
  return <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]" dir="ltr">
    <span className="block font-medium">
      {previous && previous.name !== next.name ? <><bdi>{previous.name}</bdi> → </> : null}<bdi>{next.name}</bdi>
    </span>
    {next.directory || previous?.directory ? <span className="block text-platform-caption text-[var(--cv-fg-muted)]">
      {previous && previous.directory !== next.directory ? <><bdi>{previous.directory || "."}</bdi> → </> : null}
      <bdi>{next.directory || "."}</bdi>
    </span> : null}
  </span>
}

/** Only the opened picker reads paths. The engine receives positions in
 * that exact revision. No path typed by the user becomes a write target. */
export function CodevalancheStudioTurnUndoSelection(input: {
  workspaceId: string
  runId: string
  onConfirm: (selection: UndoSelection) => void
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [session, setSession] = useState<{ id: number; workspaceId: string; runId: string } | null>(null)
  const generation = useRef(0)
  const open = session !== null && session.workspaceId === input.workspaceId && session.runId === input.runId
  if (session && !open) setSession(null)

  // Invalidate queued confirmations even when the same turn comes back later.
  useLayoutEffect(() => () => { generation.current++ }, [input.workspaceId, input.runId])

  // A close and reopen may be batched. Each opening owns a fresh file list and selection.
  function setOpen(next: boolean) {
    const id = ++generation.current
    setSession(next ? { id, workspaceId: input.workspaceId, runId: input.runId } : null)
  }

  function confirm(selection: UndoSelection) {
    if (!open || session.id !== generation.current) return
    setOpen(false)
    input.onConfirm(selection)
  }

  function retry() {
    if (open && session.id === generation.current) setOpen(true)
  }

  return <AlertDialog open={open} onOpenChange={setOpen}>
    <AlertDialogTrigger asChild>
      <Button type="button" variant="native" size="unstyled"
        className={`inline-flex items-center gap-1 hover:underline ${CHAT_META_NAME_CLASS}`}
        aria-label={t("studio.turnJournal.chooseFiles")} title={t("studio.turnJournal.chooseFiles")}>
        {t("studio.turnJournal.title")}<ChevronDown aria-hidden className="size-3" />
      </Button>
    </AlertDialogTrigger>
    {open ? <UndoSelectionContents key={session.id} {...input} onConfirm={confirm} onRetry={retry} /> : null}
  </AlertDialog>
}

function UndoSelectionContents(input: Parameters<typeof CodevalancheStudioTurnUndoSelection>[0] & { onRetry: () => void }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const [result, setResult] = useState<UndoChoices | "loading" | "failed">("loading")
  const choices = typeof result === "object" ? result : null
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())

  useEffect(() => {
    const controller = new AbortController()
    void readUndoChoices(input.workspaceId, input.runId, controller.signal).then(plan => {
      if (!controller.signal.aborted) setResult(plan)
    }).catch(() => { if (!controller.signal.aborted) setResult("failed") })
    return () => controller.abort()
  }, [input.workspaceId, input.runId])

  const matching = useMemo(() => {
    if (!choices) return []
    const term = query.trim().toLowerCase()
    return choices.selectable.filter(index => {
      const file = choices.changes[index]!
      return !term || file.path.toLowerCase().includes(term) || file.fromPath?.toLowerCase().includes(term)
    })
  }, [query, choices])

  return <AlertDialogContent className="max-h-[90vh] overflow-y-auto" data-testid="turn-undo-selection">
      <AlertDialogHeader>
        <AlertDialogTitle>{t("studio.turnJournal.chooseFiles")}</AlertDialogTitle>
        <AlertDialogDescription>{t("studio.turnJournal.selectionBody")}</AlertDialogDescription>
      </AlertDialogHeader>
      {result === "failed" ? <div role="alert" className="flex items-center justify-between gap-2 text-sm">
        {t("studio.turnJournal.unavailable")}
        <Button type="button" variant="outline" size="sm" onClick={input.onRetry}>{t("studio.turnJournal.retry")}</Button>
      </div> : !choices ? <p role="status">{t("studio.core.loading")}</p> : <>
        {choices.selectable.length !== choices.changes.length ?
          <p className="text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.turnJournal.wholeOnly")}</p> : null}
        {choices.selectable.length > 8 ? <Input type="search" value={query} aria-label={t("studio.remaining.search")}
          placeholder={t("studio.remaining.search")} onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE) }} /> : null}
        <div className="min-w-0 max-h-[min(54vh,32rem)] overflow-y-auto">
          {matching.slice(0, limit).map(index => {
            const file = choices.changes[index]!
            return <label key={index} className="flex cursor-pointer items-start gap-3 rounded-[var(--cv-radius-control)] px-2 py-2 ui-hover-surface [--cv-surface-hover:var(--cv-surface-raised)]">
              <Checkbox checked={selected.has(index)} className="mt-1 shrink-0" onChange={() => setSelected(current => {
                const next = new Set(current)
                if (next.has(index)) next.delete(index)
                else next.add(index)
                return next
              })} />
              <SelectionPath path={file.path} from={file.fromPath} />
              <span className="text-platform-caption text-[var(--cv-fg-muted)]">{t(`studio.remaining.git.${file.kind === "created" ? "added" : file.kind}`)}</span>
            </label>
          })}
          {!matching.length && query.trim() ? <p role="status">{t("studio.remaining.noFilesMatchQuery", { query })}</p> : null}
          {matching.length > limit ? <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(n => n + PAGE_SIZE)}>{t("studio.core.showMore")}</Button> : null}
        </div>
      </>}
      <AlertDialogFooter>
        <AlertDialogCancel>{t("studio.remaining.undoConfirmKeep")}</AlertDialogCancel>
        {choices && choices.selectable.length > 0 ? <AlertDialogAction variant="destructive" className="h-auto whitespace-normal"
          disabled={selected.size === 0}
          onClick={selected.size ? () => input.onConfirm({ revision: choices.revision, indices: [...selected].sort((a,b) => a-b) }) : undefined}>
          {t("studio.turnJournal.undoSelected")} ({selected.size.toLocaleString(translator.formattingLocale)})
        </AlertDialogAction> : null}
      </AlertDialogFooter>
    </AlertDialogContent>
}
