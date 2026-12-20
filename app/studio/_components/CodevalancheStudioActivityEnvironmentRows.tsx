"use client"

import { Server, Square } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow.tsx"
import { CodevalancheStudioEnvironmentChangesRow } from "./CodevalancheStudioEnvironmentChangesRow.tsx"
import type {
  CodevalancheStudioEnvironmentActivityRow,
  CodevalancheStudioEnvironmentActivitySnapshot,
  CodevalancheStudioEnvironmentKnownLocalServer,
} from "./codevalancheStudioEnvironmentActivityModel.ts"

/** Changes keeps an independent value slot for the categorized badge. */
export function CodevalancheStudioActivityEnvironmentRows(input: {
  rows: CodevalancheStudioEnvironmentActivityRow[]
  snapshot: CodevalancheStudioEnvironmentActivitySnapshot
  localServers: CodevalancheStudioEnvironmentKnownLocalServer[]
  onStopPreview: () => void
  onOpenChanges: () => void
  parentOpen?: boolean
}) {
  return <>{input.rows.map((row) => {
    if (row.id === "changes") return <CodevalancheStudioEnvironmentChangesRow
      key={row.id} label={row.label} snapshot={input.snapshot}
      onOpenChanges={input.onOpenChanges} parentOpen={input.parentOpen ?? true} />
    if (row.id === "local_servers") return input.localServers.map((server) => <CodevalancheStudioActivityRow
      key={server.id} icon={<Server aria-hidden className="size-[var(--cv-icon)]" />} label={server.label}
      title={server.detail} trailing={server.detail}
      action={server.canStop ? <Button variant="ghost" size="icon-sm"
        aria-label={studioT("studio.remaining.scripts.stopNamed", { name: server.label })}
        onClick={input.onStopPreview}><Square aria-hidden className="size-[var(--cv-icon)]" /></Button> : undefined}
    />)
    return null
  })}</>
}
