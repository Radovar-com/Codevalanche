import type {CodevalancheDiffStatEntry,CodevalancheDiffStatsInput} from '../../../lib/codevalanche/workspace/diff-stats/diffStatTypes.ts'
import type {CodevalancheStudioChangedFilesCardProps} from './codevalancheStudioChangedFilesCardProps.ts'
import type {ChangedFileLineCounts} from './changedFilesCardModel.ts'

type Input=Pick<CodevalancheStudioChangedFilesCardProps,'workspaceId'|'conversationId'|'runId'|'id'|'reviewSnapshotId'>
type ChangedFileStatsRow = {
  path: string
  change: CodevalancheStudioChangedFilesCardProps["changedFiles"][number] | null
  diff: CodevalancheStudioChangedFilesCardProps["changedFileDiffs"][number] | null
  counts: ChangedFileLineCounts | null
}

/** Historical evidence only. Its semantic identity also survives transcript array cloning. */
export function projectCodevalancheStudioChangedFilesDiffStats(input:Input, rows:readonly ChangedFileStatsRow[]):CodevalancheDiffStatsInput {
 const entries:CodevalancheDiffStatEntry[]=[]
 for(const {path,change,diff,counts} of rows){
  if(change?.changeType==='noop'&&diff?.status!=='modified')continue
  entries.push({comparison:'run',path,originPath:null,
   counts:counts&&!counts.unknown?{added:counts.added,deleted:counts.deleted}:null,
   coverage:!counts||counts.unknown?'unknown':counts.partial?'partial':'complete'})
 }
 const scope={kind:'run' as const,workspaceId:input.workspaceId,conversationId:input.conversationId,runId:input.runId,cardId:input.id}
 const identity=JSON.stringify([1,input.workspaceId,input.conversationId,input.runId,input.id,input.reviewSnapshotId??null,
  entries.map(entry=>[entry.path,entry.counts?.added??null,entry.counts?.deleted??null,entry.coverage])])
 return {identity,scope,sourceStatus:'available',entries,sourceTotals:null,expectedFileCount:entries.length,untrackedFileCount:0}
}
