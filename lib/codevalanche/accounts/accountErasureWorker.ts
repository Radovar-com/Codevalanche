import { uuid } from './accountOperationsPolicy.ts'

export type ErasureJob = {subject:string;appUserId:string;state:'requested'|'scheduled'|'identity_deleted'|'completed';dueAt:string|null}
export type CoreErasureState = {exists:false} | {exists:true;status:string;requestStatus:string|null;dueAt:string|null;subjectMatches:boolean;due?:boolean}
export interface ErasureDependencies {
 inspectCore(job:ErasureJob):Promise<CoreErasureState>
 reconcileRequest(job:ErasureJob):Promise<string>
 markScheduled(job:ErasureJob,dueAt:string):Promise<void>
 hasPurgeAuthorization(job:ErasureJob):Promise<boolean>
 authorizePurge(job:ErasureJob,dueAt:string):Promise<void>
 disableIdentity(job:ErasureJob):Promise<void>
 purgeCore(job:ErasureJob):Promise<void>
 deleteIdentity(job:ErasureJob):Promise<void>
 markIdentityDeleted(job:ErasureJob):Promise<void>
 completeInsights(job:ErasureJob):Promise<void>
}

/** Cross-store saga. Jobs are hints; only canonical state authorizes erasure.
 * A maintenance-only receipt records verified identity binding before purge.
 * The receipt survives a crash between core deletion and identity deletion. */
export async function processErasureJob(job:ErasureJob,deps:ErasureDependencies,options:{execute:boolean;now?:number}):Promise<string> {
 uuid(job.subject);uuid(job.appUserId)
 if(job.state==='completed')return 'completed'
 const core=await deps.inspectCore(job)
 if(core.exists){
  if(!core.subjectMatches)return 'blocked_identity_binding'
  if(core.requestStatus==='cancelled')return 'cancelled'
  if(job.state==='requested'){
   // A web-writable queue cannot authorize a new canonical deletion request.
   // Only recover its schedule AFTER the authenticated handler committed one.
   if(core.status!=='deletion_pending' || core.requestStatus!=='pending')return 'blocked_core_state'
   if(!options.execute)return 'would_schedule'
   const dueAt=await deps.reconcileRequest(job)
   if(!Number.isFinite(Date.parse(dueAt)))throw new Error('invalid_canonical_deadline')
   await deps.markScheduled(job,dueAt)
   return 'scheduled'
  }
  if(core.status!=='deletion_pending' || core.requestStatus!=='pending')return 'blocked_core_state'
  const due=Date.parse(core.dueAt || '')
  if(!Number.isFinite(due) || due>(options.now ?? Date.now()) || core.due===false)return 'not_due'
  if(!options.execute)return 'would_erase'
  await deps.authorizePurge(job,core.dueAt!)
  await deps.disableIdentity(job)
  // The canonical procedure independently locks and rechecks pending + due.
  await deps.purgeCore(job)
  if((await deps.inspectCore(job)).exists)throw new Error('core_purge_not_confirmed')
 }else{
  if(!await deps.hasPurgeAuthorization(job))throw new Error('missing_purge_authorization')
  if(!options.execute)return 'would_finish_erasure'
 }
 await deps.deleteIdentity(job)
 await deps.markIdentityDeleted(job)
 // This operation atomically cleans owned insights and marks the job complete.
 await deps.completeInsights(job)
 return 'completed'
}
