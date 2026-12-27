"use client"

import { useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { dictationWordsCopy } from "@/lib/localization/codevalancheDictationWordsCopy"
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { dictionary, dictionaryScope, updateWord, type Correction, type DictionaryScope } from "./dictationWords"

export function DictationWordsButton({ subject, workspaceId }: {
  subject: Parameters<typeof dictionaryScope>[0]
  workspaceId: string | null
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const scope = dictionaryScope(subject, workspaceId ?? undefined)
  if (!scope) return null
  const key = scope.project ?? scope.all
  return <>
    <Button type="button" size="sm" variant="outline" aria-haspopup="dialog"
      onClick={() => setEditing(key)}>{t("studio.dictationWords.title")}</Button>
    {editing === key ? <DictationWordsDialog key={key} scope={scope} close={() => setEditing(null)} /> : null}
  </>
}

export function DictationWordsDialog({ scope, close }: { scope: DictionaryScope; close: () => void }) {
  const [key, setKey] = useState(scope.project ?? scope.all)
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent closeLabel={t("studio.core.close")} className="max-h-[80dvh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{t("studio.dictationWords.title")}</DialogTitle>
        <DialogDescription>{t("studio.dictationWords.detail")}</DialogDescription>
      </DialogHeader>
      {scope.project ? <div className="flex flex-wrap gap-1">
        {[scope.project, scope.all].map(id =>
          <Button type="button" key={id} size="sm" variant={key === id ? "secondary" : "ghost"}
            aria-pressed={key === id} onClick={() => setKey(id)}>
            {id === scope.all ? t("studio.dictationWords.all") : t("studio.remaining.project")}
          </Button>)}
      </div> : null}
      <Terms key={key} storageKey={key}/>
    </DialogContent>
  </Dialog>
}

function Terms({ storageKey }: { storageKey: string }) {
  const { translator } = useCodevalancheStudioLocalization()
  const { protect: protectLabel, ignore, enable, hint } = dictationWordsCopy(translator.locale)
  const [entries, setEntries] = useState(() => dictionary(storageKey))
  const [failed, setFailed] = useState(false)
  const [editing, setEditing] = useState<Correction | null>(null)
  const [heard, setHeard] = useState("")
  const [written, setWritten] = useState("")
  const [protect, setProtect] = useState(false)
  const canSave = heard.trim() && (protect || written.trim())
  function edit(entry: Correction | null) {
    setFailed(false)
    setEditing(entry)
    setHeard(entry?.[0] ?? "")
    setWritten(entry?.[1] ?? "")
    setProtect(Boolean(entry?.[2]?.protect))
  }
  function apply(next: Correction[] | null, changed = editing) {
    setFailed(!next)
    if (!next) return
    setEntries(next)
    if (changed?.[0] === editing?.[0]) edit(null)
  }
  function save() {
    if (!canSave) return
    const from = heard.trim().replace(/[\p{Zs}\t]+/gu, " ")
    apply(updateWord(storageKey, from, protect ? from : written.trim(),
      { protect, ignored: Boolean(editing?.[2]?.ignored) }, editing?.[0] ?? null))
  }
  return <>
    <div className="grid gap-2" onKeyDown={event => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        save()
      }
    }}>
      <div className={protect ? "grid" : "grid gap-2 sm:grid-cols-2"}>
        <Input value={heard} maxLength={64} onChange={event => setHeard(event.target.value)} data-testid="dictation-heard"
          aria-label={t("studio.dictationWords.heard")} placeholder={t("studio.dictationWords.heard")}/>
        {!protect ? <Input value={written} maxLength={64} onChange={event => setWritten(event.target.value)} data-testid="dictation-written"
          aria-label={t("studio.remaining.replaceWith")} placeholder={t("studio.remaining.replaceWith")}/> : null}
      </div>
      <label className="flex items-center gap-2 text-platform-body">
        <Checkbox checked={protect} onChange={event => setProtect(event.target.checked)} />
        {protectLabel}
      </label>
      {protect ? <p className="text-platform-caption text-[var(--cv-fg-secondary)]">{hint}</p> : null}
    </div>
    {editing || canSave ? <div className="flex justify-end gap-2">
      {editing ? <Button type="button" size="sm" variant="outline" onClick={() => edit(null)}>{t("studio.core.cancel")}</Button> : null}
      {canSave ? <Button type="button" size="sm" data-testid="dictation-save" onClick={save}>{t("studio.core.save")}</Button> : null}
    </div> : null}
    {failed || !entries ? <p role="alert">{t("studio.dictationWords.error")}</p> : null}
    <ul className="grid min-w-0 gap-1">{entries?.map(entry => {
      const [from, to, options] = entry
      const action = options?.ignored ? enable : ignore
      return <li key={from} className="flex flex-wrap items-center gap-1 text-sm">
        <Button type="button" variant={editing?.[0] === from ? "secondary" : "ghost"} size="sm"
          className="h-auto min-w-0 flex-1 basis-36 justify-start whitespace-normal [overflow-wrap:anywhere] text-start"
          aria-label={t("studio.remaining.edit") + " " + from} onClick={() => edit(entry)}>
          <span className={options?.ignored ? "line-through" : undefined}>
            {options?.protect ? from + " · " + protectLabel : from + " → " + to}
          </span>
        </Button>
        <Button type="button" variant="ghost" size="xs" aria-label={action + " " + from}
          onClick={() => apply(updateWord(storageKey, from, to, { ...options, ignored: !options?.ignored }), entry)}>{action}</Button>
        <Button type="button" variant="ghost" size="xs" aria-label={t("studio.previewAnnotation.chip.remove", { label: from })}
          onClick={() => apply(updateWord(storageKey, from, null), entry)}>{t("studio.core.delete")}</Button>
      </li>
    })}</ul>
  </>
}
