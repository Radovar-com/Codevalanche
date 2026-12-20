'use client'

import {useEffect,useId,useState} from 'react'
import {translateCodevalancheStudio as studioT} from '@/lib/localization/codevalancheStudioLocalization'
import {normalizeCodevalanchePullRequestOid,type CodevalanchePullRequestDetail} from '@/lib/codevalanche/workspace/git/prReadModel'
import {CodevalancheStudioDiffStatsPopover,CodevalancheStudioDiffStatsTrigger,type Mode} from './CodevalancheStudioDiffStatsPopover'
import {useCodevalancheStudioPullRequestDiffStats} from './useCodevalancheStudioPullRequestDiffStats'

function repositoryFromDetail(detail:CodevalanchePullRequestDetail):string{
 try{
  const url=new URL(detail.url),parts=/^\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/iu.exec(url.pathname)
  return url.origin==='https://github.com'&&!url.username&&!url.password&&!url.search&&!url.hash&&parts&&Number(parts[3])===detail.number?`${parts[1]}/${parts[2]}`.toLowerCase():''
 }catch{return ''}
}

/** Header and popup keep the same accepted detail authority; files are lazy. */
export function CodevalancheStudioPullRequestDiffStatsSummary({workspaceId,detail,detailReadVersion,onRefreshDetail}:{workspaceId:string;detail:CodevalanchePullRequestDetail;detailReadVersion:number;onRefreshDetail:()=>Promise<void>}){
 const repository=repositoryFromDetail(detail),baseSha=normalizeCodevalanchePullRequestOid(detail.baseSha)??'',headSha=normalizeCodevalanchePullRequestOid(detail.headSha)??''
 const ownerKey=JSON.stringify([workspaceId,repository,detail.number])
 const comparisonKey=JSON.stringify([ownerKey,baseSha,headSha,detail.additions,detail.deletions,detail.changedFiles])
 const [selection,setSelection]=useState<{key:string;mode:Mode}|null>(null)
 const [reloadIntent,setReloadIntent]=useState<{ownerKey:string;version:number}|null>(null)
 const staleId=useId()
 const mode=reloadIntent?.ownerKey===ownerKey?'pinned':selection?.key===comparisonKey?selection.mode:'closed'
 const stats=useCodevalancheStudioPullRequestDiffStats({workspaceId,repository,number:detail.number,baseSha,headSha,sourceTotals:{added:detail.additions,deleted:detail.deletions},expectedFileCount:detail.changedFiles,detailReadVersion,open:mode!=='closed',onRefreshDetail})
 useEffect(()=>{
  if(!reloadIntent)return
  if(reloadIntent.ownerKey!==ownerKey){setReloadIntent(null);return}
  if(detailReadVersion>reloadIntent.version){setSelection({key:comparisonKey,mode:'pinned'});setReloadIntent(null)}
 },[comparisonKey,detailReadVersion,ownerKey,reloadIntent])
 async function reload(){
  if(reloadIntent)return
  const intent={ownerKey,version:detailReadVersion};setReloadIntent(intent)
  try{if(repository&&baseSha&&headSha)await stats.reload();else await onRefreshDetail()}catch{setReloadIntent(current=>current===intent?null:current)}
 }
 return <div data-testid="git-pull-request-diff" className="flex min-w-0 flex-wrap items-center gap-1 text-platform-caption">
  <CodevalancheStudioDiffStatsPopover key={comparisonKey} scope={{kind:'pull_request',repository,number:detail.number,baseSha,headSha}} snapshot={stats.snapshot} freshness={reloadIntent||stats.status==='loading'?'loading':stats.headerStale?'stale':stats.status==='unavailable'||stats.status==='idle'?'unavailable':'fresh'} lastReadAt={stats.lastReadAt} parentOpen mode={mode} onModeChange={next=>{if(next==='closed')setReloadIntent(null);setSelection({key:comparisonKey,mode:next})}} onReload={()=>void reload()}>
   <CodevalancheStudioDiffStatsTrigger data-testid="git-pull-request-diff-stats-trigger" totals={{added:detail.additions,deleted:detail.deletions}} fileCount={detail.changedFiles} aria-describedby={stats.headerStale?staleId:undefined}/>
  </CodevalancheStudioDiffStatsPopover>
  <span>· {studioT('studio.count.files',{count:detail.changedFiles})}</span>
  {stats.headerStale?<span id={staleId} data-testid="git-pull-request-diff-stale" className="text-[var(--cv-fg-muted)]">{studioT('studio.diffStats.snapshotChanged')}</span>:null}
 </div>
}
