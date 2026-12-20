// FN-3 worker F: the automation run ledger GET /agent/running joins to label
// rows (`readAutomationOriginsForRoots` -> `listCodevalancheDesktopAutomationRuns`
// with limit 120). Each case writes one `automations/runs.json` source under a
// fresh project root and records what the retained Node reader answers: the
// ordered (runId, automationId, startedAt, finishedAt) rows, or that it threw
// (the route then drops that root's badges).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
assert.ok(process.env.FN3_TEST_ROOT&&path.isAbsolute(process.env.FN3_TEST_ROOT),'FN3_TEST_ROOT required')
const {listCodevalancheDesktopAutomationRuns}=await import('../../lib/desktop/codevalancheDesktopAutomationStore.ts')

const def={automationId:'auto-1',revision:1,digest:'d',name:'Nightly',instructions:'Do it',modelId:'opaque/model',
  runMode:'local',trigger:{type:'manual'},retryPolicy:{strategy:'none',maxAttempts:1,baseDelayMs:1000,maxDelayMs:1000}}
const run=(over:any={})=>({runId:'arun-1',automationId:'auto-1',triggerFired:'manual',startedAt:'2026-10-29T08:00:00.000Z',
  outcome:'running',mode:'local',findings:[],changedPaths:[],...over})
const with_=(over:any)=>JSON.stringify([run(over)])
const routing={reason:'user_selected',policy:'balanced',explanation:'picked',manifestVersion:0}
const cases:Array<[string,string|null]>=[
  ['absent',null],
  ['empty',''],
  ['blank','  \n'],
  ['not_json','{'],
  ['object_not_array','{"runs":[]}'],
  ['number','7'],
  ['minimal_running',with_({})],
  ['finished',with_({finishedAt:'2026-10-29T08:05:00.000Z',outcome:'success'})],
  ['finished_empty_string',with_({finishedAt:''})],
  ['extra_keys_stripped',with_({unknownKey:{deep:true}})],
  ['missing_findings',JSON.stringify([{...run(),findings:undefined}])],
  ['bad_outcome',with_({outcome:'exploded'})],
  ['bad_trigger_fired',with_({triggerFired:'cron'})],
  ['bad_mode',with_({mode:'cloud'})],
  ['empty_run_id',with_({runId:''})],
  ['empty_started_at',with_({startedAt:''})],
  ['finished_at_number',with_({finishedAt:5})],
  ['changed_paths_number',with_({changedPaths:[1]})],
  ['finding_ok',with_({findings:[{id:'f',title:'t',severity:'high',path:'a',detail:'b'}]})],
  ['finding_bad_severity',with_({findings:[{id:'f',title:'t',severity:'critical'}]})],
  ['finding_empty_title',with_({findings:[{id:'f',title:'',severity:'low'}]})],
  ['skip_reason_ok',with_({skipReason:'app_closed',outcome:'skipped'})],
  ['skip_reason_bad',with_({skipReason:'tired'})],
  ['error_2000',with_({error:'e'.repeat(2000)})],
  ['error_2001',with_({error:'e'.repeat(2001)})],
  ['error_astral_1001',with_({error:'\u{1F600}'.repeat(1001)})],
  ['attempt_zero',with_({attempt:0})],
  ['attempt_fraction',with_({attempt:1.5})],
  ['attempt_ok',with_({attempt:3})],
  ['interrupted_string',with_({interruptedByRestart:'yes'})],
  ['delivery_resolution_bad',with_({deliveryResolution:'source_failed'})],
  ['definition_ok',with_({definition:def})],
  ['definition_revision_zero',with_({definition:{...def,revision:0}})],
  ['definition_missing_digest',with_({definition:{...def,digest:undefined}})],
  ['definition_kind_bad',with_({definition:{...def,kind:'other'}})],
  ['definition_kind_retention',with_({definition:{...def,kind:'thread_retention'}})],
  ['definition_connection_null',with_({definition:{...def,connectionId:null}})],
  ['definition_connection_empty',with_({definition:{...def,connectionId:''}})],
  ['definition_schedule_ok',with_({definition:{...def,trigger:{type:'schedule',preset:'weekly',time:'9:30',weekday:7}}})],
  ['definition_schedule_time_bad',with_({definition:{...def,trigger:{type:'schedule',preset:'daily',time:'24:00'}}})],
  ['definition_schedule_time_regex',with_({definition:{...def,trigger:{type:'schedule',preset:'daily',time:'9:3'}}})],
  ['definition_schedule_minute_60',with_({definition:{...def,trigger:{type:'schedule',preset:'daily',time:'10:60'}}})],
  ['definition_schedule_weekday_0',with_({definition:{...def,trigger:{type:'schedule',preset:'daily',weekday:0}}})],
  ['definition_schedule_preset_bad',with_({definition:{...def,trigger:{type:'schedule',preset:'monthly'}}})],
  ['definition_trigger_unknown',with_({definition:{...def,trigger:{type:'webhook'}}})],
  ['definition_retry_missing',with_({definition:{...def,retryPolicy:undefined}})],
  ['definition_retry_strategy_bad',with_({definition:{...def,retryPolicy:{...def.retryPolicy,strategy:'linear'}}})],
  ['definition_retry_cancel_string',with_({definition:{...def,retryPolicy:{...def.retryPolicy,retryCanceled:'no'}}})],
  ['definition_misfire_bad',with_({definition:{...def,misfirePolicy:'always'}})],
  ['definition_permission_codex',with_({definition:{...def,nativePermission:{contractId:'codex',value:'workspace-write',native:{permissions:'workspace-write'}}}})],
  ['definition_permission_null',with_({definition:{...def,nativePermission:null}})],
  ['definition_permission_mismatch',with_({definition:{...def,nativePermission:{contractId:'codex',value:'a',native:{permissions:'b'}}}})],
  ['definition_permission_untrimmed',with_({definition:{...def,nativePermission:{contractId:'claude-code',value:' a',native:{permissionMode:' a'}}}})],
  ['definition_permission_zcode_bad',with_({definition:{...def,nativePermission:{contractId:'zcode',value:'turbo',native:{mode:'turbo'}}}})],
  ['definition_permission_zcode_ok',with_({definition:{...def,nativePermission:{contractId:'zcode',value:'yolo',native:{mode:'yolo'}}}})],
  ['definition_permission_gemini_ok',with_({definition:{...def,nativePermission:{contractId:'gemini-cli',value:'auto_edit',native:{approvalMode:'auto_edit'}}}})],
  ['definition_permission_gemini_flag',with_({definition:{...def,nativePermission:{contractId:'gemini-cli',value:'-y',native:{approvalMode:'-y'}}}})],
  ['definition_permission_default',with_({definition:{...def,nativePermission:{contractId:'gemini-cli',value:'codevalanche:harness-default',native:{approvalMode:'codevalanche:harness-default'}}}})],
  ['definition_permission_other_contract',with_({definition:{...def,nativePermission:{contractId:'grok',value:'x',native:{mode:'x'}}}})],
  ['definition_permission_long',with_({definition:{...def,nativePermission:{contractId:'codex',value:'p'.repeat(257),native:{permissions:'p'.repeat(257)}}}})],
  ['definition_permission_array',with_({definition:{...def,nativePermission:[]}})],
  ['retention_receipt_ok',with_({retentionUndoReceipt:{expiresAt:'2026-10-30T00:00:00+02:00',archived:[{threadId:'t',updatedAt:'2026-10-29T00:00:00Z'}]}})],
  ['retention_receipt_bad_date',with_({retentionUndoReceipt:{expiresAt:'tomorrow',archived:[]}})],
  ['retention_receipt_date_only',with_({retentionUndoReceipt:{expiresAt:'2026-10-30',archived:[]}})],
  ['retention_receipt_fraction',with_({retentionUndoReceipt:{expiresAt:'2026-10-30T00:00:00.123456789Z',archived:[]}})],
  ['retention_receipt_no_seconds',with_({retentionUndoReceipt:{expiresAt:'2026-10-30T00:00Z',archived:[]}})],
  ['native_authority_ok',with_({nativeAuthority:{authorityId:'a'},nativeDelivery:{deliveryId:'d'},nativeRoot:{rootOccurrenceId:'r'},nativeProjections:[{projectionId:'p'}]})],
  ['native_authority_long',with_({nativeAuthority:{authorityId:'a'.repeat(257)}})],
  ['native_root_512',with_({nativeRoot:{rootOccurrenceId:'r'.repeat(512)}})],
  ['native_projections_65',with_({nativeProjections:Array.from({length:65},(_,i)=>({projectionId:`p${i}`}))})],
  ['resolved_model_empty',with_({resolvedModelId:''})],
  ['routing_ok',with_({modelRouting:{...routing,attempts:[{modelId:'m',outcome:'rate_limit'}],executedModelId:'m'}})],
  ['routing_reason_bad',with_({modelRouting:{...routing,reason:'vibes'}})],
  ['routing_policy_bad',with_({modelRouting:{...routing,policy:'cheap'}})],
  ['routing_manifest_negative',with_({modelRouting:{...routing,manifestVersion:-1}})],
  ['routing_attempts_7',with_({modelRouting:{...routing,attempts:Array.from({length:7},()=>({modelId:'m',outcome:'success'}))}})],
  ['routing_attempt_outcome_bad',with_({modelRouting:{...routing,attempts:[{modelId:'m',outcome:'meh'}]}})],
  ['routing_fallback_empty_item',with_({modelRouting:{...routing,fallbackChain:['']}})],
  ['routing_legacy_reason',with_({modelRouting:{...routing,reason:'no_enabled_candidates_default'}})],
  ['one_bad_row_poisons_all',JSON.stringify([run({runId:'good'}),run({runId:'bad',outcome:'nope'})])],
  ['null_entry',JSON.stringify([run(),null])],
  ['order_and_case',JSON.stringify([
    run({runId:'a',startedAt:'2026-10-29T08:00:00.000Z'}),
    run({runId:'b',startedAt:'2026-10-29T09:00:00.000Z',finishedAt:'2026-10-29T09:01:00.000Z'}),
    run({runId:'c',startedAt:'2026-10-29t08:30:00.000Z'}),
    run({runId:'d',startedAt:'2026-10-29T08:30:00.000Z',automationId:'auto-2'}),
    run({runId:'e',startedAt:'zeta'}),
    run({runId:'f',startedAt:'Zeta'}),
    run({runId:'g',startedAt:'2026-10-29T08:30:00.000Z',automationId:'auto-3'}),
  ])],
  ['duplicate_run_ids',JSON.stringify([run({runId:'x',automationId:'first'}),run({runId:'x',automationId:'second',startedAt:'2026-10-29T07:00:00.000Z'})])],
  ['limit_120',JSON.stringify(Array.from({length:125},(_,i)=>run({runId:`r${i}`,startedAt:`2026-10-29T08:${String(i%60).padStart(2,'0')}:${String(Math.floor(i/60)).padStart(2,'0')}.000Z`})))],
]
const out:any[]=[]
for(const [name,source] of cases){
  const root=fs.mkdtempSync(path.join(process.env.FN3_TEST_ROOT!,'auto-oracle-'))
  if(source!==null){fs.mkdirSync(path.join(root,'.creator','automations'),{recursive:true});fs.writeFileSync(path.join(root,'.creator','automations','runs.json'),source)}
  try{
    const runs=await listCodevalancheDesktopAutomationRuns({workspaceRoot:root,limit:120})
    out.push({name,source,ok:true,runs:runs.map(r=>({runId:r.runId,automationId:r.automationId,startedAt:r.startedAt,finishedAt:r.finishedAt??null}))})
  }catch{out.push({name,source,ok:false})}
  fs.rmSync(root,{recursive:true,force:true})
}
fs.writeFileSync('tests/fixtures/fn3-agent-runtime/automation-origins-node.json',JSON.stringify({cases:out},null,1)+'\n')
console.log(`captured ${out.length} automation ledger cases; ${out.filter(c=>!c.ok).length} refused`)
