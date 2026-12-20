"use client"

import { useState } from "react"
import { FileDiff } from "@/components/ui/icons"
import type { CodevalancheStudioEnvironmentActivitySnapshot } from "./codevalancheStudioEnvironmentActivityModel.ts"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow.tsx"
import { useOptionalCodevalancheStudioActivitySnapshot } from "./codevalancheStudioActivitySnapshot.tsx"
import {
  CodevalancheStudioDiffStatsPopover,
  CodevalancheStudioDiffStatsTrigger,
  type CodevalancheStudioDiffStatsPopoverMode,
} from "./CodevalancheStudioDiffStatsPopover.tsx"

/** The row label navigates; its sibling numeric button inspects this same read. */
export function CodevalancheStudioEnvironmentChangesRow(input: {
  snapshot: CodevalancheStudioEnvironmentActivitySnapshot
  label: string
  onOpenChanges: () => void
  parentOpen: boolean
}) {
  const read = useOptionalCodevalancheStudioActivitySnapshot()
  const [mode, setMode] = useState<CodevalancheStudioDiffStatsPopoverMode>("closed")
  const stats = input.snapshot.diffStats ?? null
  const totals = stats
    ? stats.state !== "unavailable" && stats.hasKnownLineCounts ? stats.sourceTotals ?? stats.knownTotals : null
    : input.snapshot.additions !== null && input.snapshot.deletions !== null
      ? { added: input.snapshot.additions, deleted: input.snapshot.deletions } : null
  const countCompleteness = read?.snapshot?.counts.completeness ?? "exact"
  const value = input.snapshot.repositoryRoot ? <CodevalancheStudioDiffStatsPopover
    scope={{ kind: "local_repository", repositoryRoot: input.snapshot.repositoryRoot }}
    snapshot={stats} freshness={read?.freshness ?? (stats ? "fresh" : "unavailable")}
    lastReadAt={input.snapshot.generatedAt} mode={mode} onModeChange={setMode}
    parentOpen={input.parentOpen} onReload={read ? () => void read.refresh() : undefined}
    untrackedCountCompleteness={countCompleteness}
  >
    <CodevalancheStudioDiffStatsTrigger
      totals={totals && (totals.added > 0 || totals.deleted > 0) ? totals : null}
      fileCount={input.snapshot.changedFileCount} countsCompleteness={countCompleteness}
    />
  </CodevalancheStudioDiffStatsPopover> : null
  return <CodevalancheStudioActivityRow icon={<FileDiff aria-hidden className="size-[var(--cv-icon)]" />}
    label={input.label} onClick={input.onOpenChanges} value={value} />
}
