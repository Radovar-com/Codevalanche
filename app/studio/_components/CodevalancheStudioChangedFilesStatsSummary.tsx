'use client'

import {memo,useId,useMemo,useState} from 'react'
import {translateCodevalancheStudio as studioT} from '@/lib/localization/codevalancheStudioLocalization'
import {buildCodevalancheDiffStatsSnapshot} from '@/lib/codevalanche/workspace/diff-stats/buildDiffStats'
import type {CodevalancheDiffStatsInput} from '@/lib/codevalanche/workspace/diff-stats/diffStatTypes'
import {CodevalancheStudioDiffStatsPopover,CodevalancheStudioDiffStatsTrigger,type Mode} from './CodevalancheStudioDiffStatsPopover'

/** Parent token renders may clone every array; only changed evidence reruns classification. */
export const CodevalancheStudioChangedFilesStatsSummary=memo(function ChangedFilesStatsSummary({projection}:{projection:CodevalancheDiffStatsInput}){
 const snapshot=useMemo(()=>buildCodevalancheDiffStatsSnapshot(projection),[projection])
 const [selection,setSelection]=useState<{identity:string;mode:Mode}|null>(null)
 const mode=selection?.identity===projection.identity?selection.mode:'closed'
 const partialId=useId(),partial=snapshot.state==='partial'
 return <span className="inline-flex min-w-0 items-center gap-1">
  <CodevalancheStudioDiffStatsPopover scope={projection.scope} snapshot={snapshot} freshness="fresh" lastReadAt={null} parentOpen mode={mode} onModeChange={next=>setSelection({identity:projection.identity,mode:next})}>
   <CodevalancheStudioDiffStatsTrigger totals={snapshot.hasKnownLineCounts?snapshot.knownTotals:null} fileCount={snapshot.coverage.observedFileCount} aria-describedby={partial?partialId:undefined}/>
  </CodevalancheStudioDiffStatsPopover>
  {partial?<span id={partialId} className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT('studio.remaining.partial')}</span>:null}
 </span>
},(previous,next)=>previous.projection.identity===next.projection.identity)
