"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS } from "@/lib/desktop/plugins/index.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { listPlugins } from "../../../lib/generated/contracts/workspace-routes/plugin-operations.ts"
import { readPluginReferences } from "../../../lib/desktop/plugins/index.ts"

export type ComposerPlugins = {
  workspaceId: string
  conversationId: string | null
  harness: "codex" | "claude-code"
  onSelect: (text: string) => void
}

export function CodevalancheStudioComposerPluginPicker({ workspaceId, harness, onSelect, close }: ComposerPlugins & {close: () => void}) {
  const [revision, retry] = useState(0)
  const scope = JSON.stringify([workspaceId, harness, revision])
  const [result, setResult] = useState<{ scope: string; names: string[] | null; incomplete?: boolean }>()
  const names = result?.scope === scope ? result.names : undefined
  const [query, search] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      const response = await requestCodevalancheRoute(...listPlugins(workspaceId, controller.signal))
      const options = await readPluginReferences(response, workspaceId, harness)
      if (!controller.signal.aborted) setResult({ scope, ...(options ?? { names: null }) })
    }
    void read().catch(() => { if (!controller.signal.aborted) setResult({ scope, names: null }) })
    return () => controller.abort()
  }, [workspaceId, harness, scope])
  const incomplete = result?.scope === scope && result.incomplete
  const matches = names?.filter(name => name.toLowerCase().includes(query.trim().toLowerCase()))
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{settingsT("settings.plugins.title")} · {CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS[harness]}</DialogTitle>
        <DialogDescription>{settingsT("settings.plugins.access.draft")}</DialogDescription>
      </DialogHeader>
      {names === null || incomplete ? <><p role="alert">{settingsT("settings.plugins.loadFailed")}</p>
        <Button type="button" variant="outline" onClick={() => retry(value => value + 1)}>{settingsT("common.refresh")}</Button></>
        : null}
      {names === null ? null : !matches ? <p role="status">{settingsT("settings.plugins.loading")}</p>
        : <>
          <Input type="search" autoComplete="off" value={query} onChange={event => search(event.target.value)}
            aria-label={settingsT("settings.plugins.searchPlaceholder")} placeholder={settingsT("settings.plugins.searchPlaceholder")}/>
          <div className="grid cv-plugin-options gap-1 overflow-y-auto">
            {matches.map(name => <Button key={name} type="button" variant="ghost" className="justify-start"
              onClick={() => { close(); onSelect(`@${name} `) }}><span className="truncate">{name}</span></Button>)}
            {!incomplete && !matches.length ? <p role="status" className="text-sm text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.title")} · 0</p> : null}
          </div>
        </>}
    </DialogContent>
  </Dialog>
}