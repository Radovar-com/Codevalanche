import { CODEVALANCHE_DIFF_STAT_CATEGORIES, type CodevalancheDiffStatCounts, type CodevalancheDiffStatScope, type CodevalancheDiffStatsSnapshot } from '../../../lib/codevalanche/workspace/diff-stats/diffStatTypes.ts'
import { formatCodevalancheStudioDateTime, formatCodevalancheStudioNumber, translateCodevalancheStudio as studioT } from '../../../lib/localization/codevalancheStudioLocalization.ts'
import type { CodevalancheTranslator } from '../../../lib/localization/codevalancheLocaleMessages.ts'
import type { CodevalancheStudioLocaleKey } from '../../../lib/localization/codevalancheStudioLocaleKeys.ts'

export type CodevalancheStudioDiffStatsPopoverMode = 'closed' | 'preview' | 'pinned'
export type CodevalancheStudioDiffStatsFreshness = 'fresh' | 'stale' | 'loading' | 'unavailable'
type MetricRow = Readonly<{label:string;added:string;deleted:string}>
export type CodevalancheStudioDiffStatsPopoverView = Readonly<{
  title:string
  scopeDescription:string
  columns: readonly [string,string,string]
  rows: readonly (MetricRow & {category:string})[]
  total:MetricRow|null
  subtotal:MetricRow|null
  footers:readonly string[]
  status:string|null
  canReload:boolean
  accessibleSummary:string
}>

/** Snapshot identity changes on every read; only comparison scope closes the surface. */
export function codevalancheStudioDiffStatsScopeKey(scope: CodevalancheDiffStatScope): string {
  switch(scope.kind) {
    case 'local_repository': case 'staged': case 'unstaged': return JSON.stringify([scope.kind,scope.repositoryRoot])
    case 'run': return JSON.stringify([scope.kind,scope.workspaceId,scope.conversationId,scope.runId,scope.cardId])
    case 'pull_request': return JSON.stringify([scope.kind,scope.repository,scope.number,scope.baseSha,scope.headSha])
  }
}

const scopeNames = {local_repository:'local',staged:'staged',unstaged:'unstaged',run:'run',pull_request:'pullRequest'} as const
const reasonKeys = {
  provider_limit:'studio.diffStats.providerLimit', pagination_failed:'studio.diffStats.readInterrupted',
  budget_exceeded:'studio.diffStats.readInterrupted',totals_mismatch:'studio.diffStats.totalsMismatch',
  snapshot_changed:'studio.diffStats.snapshotChanged',
} as const

export function buildCodevalancheStudioDiffStatsPopoverView(input: {
  scope:CodevalancheDiffStatScope
  snapshot:CodevalancheDiffStatsSnapshot|null
  freshness:CodevalancheStudioDiffStatsFreshness
  lastReadAt:string|null
  mode:CodevalancheStudioDiffStatsPopoverMode
  untrackedCountCompleteness?:'exact'|'lower_bound'
  translator?:CodevalancheTranslator
}): CodevalancheStudioDiffStatsPopoverView {
  const t=input.translator ? input.translator.t.bind(input.translator) : studioT
  const number=(value:number)=>formatCodevalancheStudioNumber(value,input.translator)
  const key=scopeNames[input.scope.kind]
  const title=t(`studio.diffStats.title.${key}` as CodevalancheStudioLocaleKey,input.scope.kind==='pull_request'?{number:number(input.scope.number)}:undefined)
  const scopeDescription=t(`studio.diffStats.scope.${key}` as CodevalancheStudioLocaleKey)
  const columns=[t('studio.diffStats.column.category'),t('studio.diffStats.column.added'),t('studio.diffStats.column.deleted')] as const
  const metric=(label:string,counts:CodevalancheDiffStatCounts|null):MetricRow=>({label,added:counts?number(counts.added):'—',deleted:counts?number(counts.deleted):'—'})
  const snapshot=input.snapshot
  const valid=input.freshness!=='unavailable'&&snapshot&&snapshot.state!=='unavailable'&&codevalancheStudioDiffStatsScopeKey(snapshot.scope)===codevalancheStudioDiffStatsScopeKey(input.scope)
  const rows: (MetricRow & {category:string})[]=[]
  const footers:string[]=[]
  let status:string|null=null,total:MetricRow|null=null,subtotal:MetricRow|null=null
  if(!valid) status=t(input.freshness==='loading'?'studio.diffStats.loading':'studio.diffStats.unavailable')
  else {
    for(const category of CODEVALANCHE_DIFF_STAT_CATEGORIES) {
      const summary=snapshot.categories.find(row=>row.category===category&&row.fileCount>0)
      if(summary) rows.push({category,...metric(t(`studio.diffStats.category.${category}` as CodevalancheStudioLocaleKey),summary.hasKnownLineCounts?summary.knownTotals:null)})
    }
    const partial=snapshot.state==='partial'
    if(partial) {
      status=t('studio.diffStats.partial')
      subtotal=metric(t('studio.diffStats.subtotal'),snapshot.hasKnownLineCounts?snapshot.knownTotals:null)
    }
    total=metric(t('studio.diffStats.total'),partial?snapshot.sourceTotals:snapshot.hasKnownLineCounts&&snapshot.coverage.observedFileCount>0?(snapshot.sourceTotals??snapshot.knownTotals):null)
    if(snapshot.coverage.observedFileCount===0&&snapshot.coverage.untrackedFileCount===0&&!partial) {
      status=t('studio.diffStats.noChanges');total=null
    }
    if(partial&&snapshot.coverage.expectedFileCount!==null)footers.push(t('studio.diffStats.coverage',{observed:number(snapshot.coverage.observedFileCount),expected:number(snapshot.coverage.expectedFileCount)}))
    if(snapshot.coverage.binaryFileCount>0)footers.push(t('studio.diffStats.binary',{count:number(snapshot.coverage.binaryFileCount)}))
    if(snapshot.coverage.untrackedFileCount>0)footers.push(t(input.untrackedCountCompleteness==='lower_bound'?'studio.diffStats.untrackedLowerBound':'studio.diffStats.untracked',{count:number(snapshot.coverage.untrackedFileCount)}))
    const incomplete=snapshot.categories.reduce((count,row)=>count+row.incompleteFileCount,0)
    if(incomplete>0)footers.push(t('studio.diffStats.unknown',{count:number(incomplete)}))
  }
  const sameScope=snapshot&&(snapshot.scope===null||codevalancheStudioDiffStatsScopeKey(snapshot.scope)===codevalancheStudioDiffStatsScopeKey(input.scope))
  if(sameScope&&snapshot?.reason&&snapshot.reason in reasonKeys)footers.push(t(reasonKeys[snapshot.reason as keyof typeof reasonKeys]))
  if(valid&&input.freshness==='stale')footers.push(t('studio.activity.read.stale'))
  if(valid&&input.freshness==='loading')footers.push(t('studio.diffStats.loading'))
  if(valid&&input.lastReadAt)footers.push(t('studio.diffStats.lastRead',{time:formatCodevalancheStudioDateTime(input.lastReadAt,input.translator)}))
  const canReload=input.mode==='pinned'&&input.freshness!=='loading'&&(!valid||snapshot?.state==='partial'||input.freshness==='stale')
  const accessibleSummary=[title,status,...rows.map(row=>`${row.label}: ${columns[1]} ${row.added}, ${columns[2]} ${row.deleted}`),...[subtotal,total].filter((row):row is MetricRow=>Boolean(row)).map(row=>`${row.label}: ${columns[1]} ${row.added}, ${columns[2]} ${row.deleted}`),scopeDescription,...footers].filter(Boolean).join('. ')
  return {title,scopeDescription,columns,rows,total,subtotal,footers,status,canReload,accessibleSummary}
}
