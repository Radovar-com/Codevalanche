'use client'

import { useState } from 'react'
import type { CodevalancheDiffStatsSnapshot } from '@/lib/codevalanche/workspace/diff-stats/diffStatTypes'
import { CodevalancheStudioDiffStatsPopover, CodevalancheStudioDiffStatsTrigger, type Mode } from './CodevalancheStudioDiffStatsPopover'

/** Each group owns its controlled popup; editing the commit draft keeps its data. */
export function CodevalancheStudioGitChangesDiffStatsSummary({snapshot,group,repositoryRoot,fileCount,loading,lastReadAt}: {
  snapshot:CodevalancheDiffStatsSnapshot
  group:'staged'|'unstaged'
  repositoryRoot:string
  fileCount:number
  loading:boolean
  lastReadAt:string|null
}) {
  const [mode,setMode]=useState<Mode>('closed')
  const totals=snapshot.state!=='unavailable'&&snapshot.hasKnownLineCounts?snapshot.sourceTotals??snapshot.knownTotals:null
  return <CodevalancheStudioDiffStatsPopover scope={{kind:group,repositoryRoot}} snapshot={snapshot} freshness={loading?'loading':'fresh'} lastReadAt={lastReadAt} mode={mode} onModeChange={setMode} parentOpen>
    <CodevalancheStudioDiffStatsTrigger totals={totals} fileCount={fileCount}/>
  </CodevalancheStudioDiffStatsPopover>
}
