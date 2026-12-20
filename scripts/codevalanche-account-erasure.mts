import { Pool, type PoolClient } from 'pg'
import { processErasureJob, type ErasureDependencies, type ErasureJob } from '../lib/codevalanche/accounts/accountErasureWorker.ts'
import { setCodevalancheAccountsRequestContext, withCodevalancheAccountsTransaction } from '../lib/codevalanche/accounts/accountsDb.ts'
import { accountServiceConfig, identityAdmin } from '../lib/codevalanche/accounts/accountIdentityService.ts'
import { AccountOperationError } from '../lib/codevalanche/accounts/accountOperationsPolicy.ts'

// Intentionally defaults to inspection. No deployment, migration or scheduled
// invocation is installed here. --execute is required for any durable write.
const args=process.argv.slice(2)
const execute=args.includes('--execute')
const limitArg=args.find(a=>a.startsWith('--limit='))
const limit=limitArg?Number(limitArg.slice(8)):25
if(args.some(a=>a!=='--execute' && a!=='--dry-run' && !a.startsWith('--limit=')) || (args.includes('--execute') && args.includes('--dry-run')) || !Number.isInteger(limit) || limit<1 || limit>100){
 console.error('Usage: node --experimental-strip-types scripts/codevalanche-account-erasure.mts [--dry-run | --execute] [--limit=1..100]')
 process.exitCode=2
}else{
 await run().catch(()=>{console.error('Account erasure failed. Pending work remains retryable; no successful completion is claimed. Connection and identity details are withheld.');process.exitCode=1})
}

async function verifyMaintenance(client:PoolClient,role:string,schema:string) {
 const result=await client.query(`SELECT current_user AS role,session_user AS session_role,
  r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
  OR EXISTS(SELECT 1 FROM pg_database d WHERE d.datname=current_database() AND d.datdba=r.oid)
  OR EXISTS(SELECT 1 FROM pg_roles inherited WHERE inherited.oid<>r.oid AND pg_has_role(r.oid,inherited.oid,'MEMBER'))
  OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname=$1 AND n.nspowner=r.oid)
  OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relowner=r.oid)
  OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proowner=r.oid)
  AS unsafe FROM pg_roles r WHERE r.rolname=current_user`,[schema])
 const row=result.rows[0]
 if(row?.role!==role || row.session_role!==role || row.unsafe!==false)throw new Error('unsafe_maintenance_role')
 if(schema==='public'){
  const direct=await client.query("SELECT has_table_privilege(current_user,'public.app_user','DELETE') AS direct_delete")
  if(direct.rows[0]?.direct_delete!==false)throw new Error('unsafe_core_delete_grant')
 }
}

async function run() {
 const required=(name:string)=>{const v=process.env[name]?.trim();if(!v)throw new Error('worker_configuration_missing');return v}
 const pools:Pool[]=[]
 let idleFailure=false
 const pool=(name:string)=>{const p=new Pool({connectionString:required(name),max:1,connectionTimeoutMillis:5000,statement_timeout:10000});p.on('error',()=>{idleFailure=true});pools.push(p);return p}
 let insights:PoolClient|undefined,maintenance:PoolClient|undefined,locked=false
 try {
  const insightsPool=pool('CODEVALANCHE_INSIGHTS_MAINTENANCE_URL')
  const runtimePool=pool('CODEVALANCHE_DATABASE_URL')
  insights=await insightsPool.connect()
  await verifyMaintenance(insights,'codevalanche_insights_maintenance','insights')
  const receiptGrants=await insights.query("SELECT has_table_privilege('codevalanche_insights_app','insights.erasure_receipt','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS writable")
  if(receiptGrants.rows[0]?.writable!==false)throw new Error('web_runtime_can_forge_erasure_receipts')
  const acquired=await insights.query('SELECT pg_try_advisory_lock(731946, 1) AS acquired')
  if(acquired.rows[0]?.acquired!==true)throw new Error('erasure_worker_already_running')
  locked=true
  if(execute){maintenance=await pool('CODEVALANCHE_DATABASE_MAINTENANCE_URL').connect();await verifyMaintenance(maintenance,'creator_maintenance_app','public')}
  const issuer=accountServiceConfig().issuer
  const query=async(sql:string,params:unknown[]=[])=>{if(idleFailure)throw new Error('worker_connection_failed');return insights!.query(sql,params)}
  const inCore=<T>(job:ErasureJob,fn:(client:Parameters<Parameters<typeof withCodevalancheAccountsTransaction>[0]>[0])=>Promise<T>)=>withCodevalancheAccountsTransaction(async client=>{await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await setCodevalancheAccountsRequestContext(client,{appUserId:job.appUserId});return fn(client)},{pool:runtimePool})
  const idempotentIdentity=async(job:ErasureJob,method:string,suffix='',body?:unknown)=>{
   try{await identityAdmin(`/users/${job.subject}${suffix}`,method,body)}catch(error){if(!(error instanceof AccountOperationError && error.status===404))throw error}
  }
  const deps:ErasureDependencies={
   inspectCore:job=>inCore(job,async client=>{
    const result=await client.query(`SELECT u.status,r.status AS request_status,r.scheduled_purge_at,
     r.scheduled_purge_at<=now() AS due,
     EXISTS(SELECT 1 FROM public.auth_identity i WHERE i.user_id=u.id AND i.issuer=$2 AND i.subject=$3) AS subject_matches
     FROM public.app_user u LEFT JOIN public.account_deletion_request r ON r.user_id=u.id WHERE u.id=$1::uuid`,[job.appUserId,issuer,job.subject])
    const row=result.rows[0]
    return row?{exists:true,status:String(row.status),requestStatus:row.request_status?String(row.request_status):null,dueAt:row.scheduled_purge_at?new Date(String(row.scheduled_purge_at)).toISOString():null,subjectMatches:row.subject_matches===true,due:row.due===true}:{exists:false}
   }),
   reconcileRequest:job=>inCore(job,async client=>{
    // A queue job is not authority to create/reopen a canonical request. Read
    // its committed deadline only; the authenticated handler owns scheduling.
    const eligibility=await client.query(`SELECT u.status,r.status AS request_status,
     r.scheduled_purge_at,
     EXISTS(SELECT 1 FROM public.auth_identity i WHERE i.user_id=u.id AND i.issuer=$2 AND i.subject=$3) AS subject_matches
     FROM public.app_user u LEFT JOIN public.account_deletion_request r ON r.user_id=u.id WHERE u.id=$1::uuid`,[job.appUserId,issuer,job.subject])
    const current=eligibility.rows[0]
    if(current?.subject_matches!==true || current.status!=='deletion_pending' || current.request_status!=='pending' || !current.scheduled_purge_at)throw new Error('deletion_request_no_longer_authorized')
    return new Date(String(current.scheduled_purge_at)).toISOString()
   }),
   markScheduled:async(job,dueAt)=>{await query("UPDATE insights.deletion_job SET state='scheduled',due_at=$3 WHERE subject=$1 AND app_user_id=$2 AND state='requested'",[job.subject,job.appUserId,dueAt])},
   hasPurgeAuthorization:async job=>{const r=await query('SELECT subject FROM insights.erasure_receipt WHERE subject=$1 AND app_user_id=$2 AND canonical_due_at<=now()',[job.subject,job.appUserId]);return r.rows.length===1},
   authorizePurge:async(job,dueAt)=>{
    await query('INSERT INTO insights.erasure_receipt(subject,app_user_id,canonical_due_at) VALUES($1,$2,$3) ON CONFLICT(subject) DO NOTHING',[job.subject,job.appUserId,dueAt])
    if(!await deps.hasPurgeAuthorization(job))throw new Error('purge_authorization_conflict')
   },
   disableIdentity:async job=>{await idempotentIdentity(job,'PUT','',{enabled:false,notBefore:Math.floor(Date.now()/1000)});await idempotentIdentity(job,'POST','/logout')},
   purgeCore:async job=>{if(!maintenance)throw new Error('execution_not_enabled');await maintenance.query('SELECT public.creator_purge_account($1::uuid)',[job.appUserId])},
   deleteIdentity:job=>idempotentIdentity(job,'DELETE'),
   markIdentityDeleted:async job=>{await query("UPDATE insights.deletion_job SET state='identity_deleted' WHERE subject=$1 AND app_user_id=$2 AND state<>'completed'",[job.subject,job.appUserId])},
   completeInsights:async job=>{
    await query('BEGIN')
    try{
     await query('DELETE FROM insights.event WHERE user_id=$1',[job.subject])
     await query('DELETE FROM insights.feedback WHERE user_id=$1',[job.subject])
     await query('DELETE FROM insights.account_reference WHERE subject=$1 AND app_user_id=$2',[job.subject,job.appUserId])
     const done=await query("UPDATE insights.deletion_job SET state='completed' WHERE subject=$1 AND app_user_id=$2 AND state='identity_deleted' RETURNING subject",[job.subject,job.appUserId])
     if(done.rows.length!==1)throw new Error('erasure_job_state_changed')
     await query('COMMIT')
    }catch(error){await insights!.query('ROLLBACK');throw error}
   },
  }
  const jobs=await query("SELECT subject,app_user_id,state,due_at FROM insights.deletion_job WHERE state IN ('requested','identity_deleted') OR (state='scheduled' AND due_at<=now()) ORDER BY CASE state WHEN 'identity_deleted' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END,created_at LIMIT $1",[limit])
  const outcomes:Record<string,number>={}
  for(const row of jobs.rows){
   if(idleFailure)throw new Error('worker_connection_failed')
   const outcome=await processErasureJob({subject:row.subject,appUserId:row.app_user_id,state:row.state,dueAt:row.due_at?new Date(row.due_at).toISOString():null},deps,{execute})
   outcomes[outcome]=(outcomes[outcome] || 0)+1
  }
  console.log(JSON.stringify({mode:execute?'execute':'dry-run',examined:jobs.rows.length,outcomes}))
 }finally{
  try{if(locked && insights)await insights.query('SELECT pg_advisory_unlock(731946, 1)')}finally{
   insights?.release();maintenance?.release();await Promise.all(pools.map(p=>p.end()))
  }
 }
}
