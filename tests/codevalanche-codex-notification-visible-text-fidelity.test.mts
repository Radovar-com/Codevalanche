import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodexNotificationHandler } from '../lib/desktop/codexCliRunNotificationOwner.ts'
import { classifyCodexItemActivity, readCodexPlanStepsFromItem } from '../lib/desktop/codexCliRunNotificationProjection.ts'
import { AGENT_PLAN_STEP_TITLE_MAX, AGENT_PLAN_ACTIVITY_TARGET_MAX } from '../lib/agent/codevalancheAgentPlanEnvelope.ts'
import { redactSecretLikeJsonLines } from '../lib/agent/codevalancheSecretLikeRedaction.ts'

function receiver(key:string){
  const frames:any[]=[],paths=new Map<string,readonly string[]>(),state={threadId:'false-thread401',turnId:'false-turn401',planSteps:[] as any[],planCurrentStepId:null,activePlanActivityItemId:null,planActivity:null as any,assistantMessage:'',attachmentAcknowledged:true,usage:null,contextWindow:null,terminalSettled:false}
  const handler=createCodexNotificationHandler({apiKey:key,pendingFileChangePaths:paths,readNestedId:value=>value&&typeof value==='object'?(value as any).id??null:null,
    emitProtocolEvent:(method,params)=>frames.push({method,params}),observePluginMcpStartup(){},startPrefillWaiting(){},stopPrefillWaiting(){},emitAgentPlan(){},itemCounts:{},emitSteerPickups(){},attachments:[],hasExactAttachmentAcknowledgement:()=>true,
    steerPickups:{} as never,selectedModelId:'false-model',choice:{connectionId:'false-connection'},readLocalEngineContextWindow:()=>null,credentialRoute:'openai_api_key',usageEnv:{},signInScope:null,observedRateLimitWindows:{current:[]},onTokenUsage(){},onTransportError(){},terminalResolve(){},
  },state)
  return{handler,state,frames,paths}
}

test('P18 independent leaf controls: lexical completed JSON, original IDs, file paths and tool names',()=>{
  const actual=receiver('401'), text='{"401":"ordinary","status":401,"seq":900719925474099312345,"message":"401","escaped":"\\u0034\\u0030\\u0031"}'
  const params={threadId:'false-thread401',turnId:'false-turn401',item:{id:'false-item401',type:'agentMessage',text}}
  actual.handler('item/completed',params)
  assert.equal(actual.state.assistantMessage,redactSecretLikeJsonLines(text,{knownSecrets:['401']}))
  assert.equal(actual.frames[0].params,params,'raw forwarding is same input; no all-params roundtrip')
  assert.equal(actual.state.threadId,'false-thread401')
  const edit={id:'false-edit401',type:'fileChange',changes:[{path:'C:\\false\\folder401\\a.ts'}]},tool={id:'false-tool401',type:'mcpToolCall',tool:'false.tool401'}
  actual.handler('item/started',{threadId:'false-thread401',item:edit})
  assert.deepEqual(actual.state.planActivity,classifyCodexItemActivity(edit.type,edit))
  assert.deepEqual(actual.paths.get(edit.id),['C:\\false\\folder401\\a.ts'])
  actual.handler('item/started',{threadId:'false-thread401',item:tool})
  assert.deepEqual(actual.state.planActivity,classifyCodexItemActivity(tool.type,tool))
})

test('P18 independent truncation: known credentials crossing existing display ceilings are redacted before clipping',()=>{
  const key='opaque-r08-key',redact=(text:string)=>redactSecretLikeJsonLines(text,{knownSecrets:[key]}),failures:unknown[]=[]
  const title='x'.repeat(AGENT_PLAN_STEP_TITLE_MAX-6)+key+' ordinary suffix'
  const plan=receiver(key),payload={threadId:'false-thread401',turnId:'false-turn401',plan:[{step:title,status:'pending'}]}
  plan.handler('turn/plan/updated',payload)
  const expectedSteps=readCodexPlanStepsFromItem('plan',{...payload,plan:[{step:redact(title),status:'pending'}]})
  const planObservation={surface:'plan title',limit:AGENT_PLAN_STEP_TITLE_MAX,expected:expectedSteps,actual:plan.state.planSteps}
  console.log(JSON.stringify({kind:'P18_TRUNCATED_KNOWN',...planObservation}))
  if(JSON.stringify(plan.state.planSteps)!==JSON.stringify(expectedSteps))failures.push(planObservation)
  for(const type of ['commandExecution','webSearch']){
    const actual=receiver(key),field=type==='commandExecution'?'command':'query'
    const value=(type==='commandExecution'?'echo ':'')+'x'.repeat(AGENT_PLAN_ACTIVITY_TARGET_MAX-11)+key+' ordinary suffix'
    const item={id:'false-active-item401',type,[field]:value}
    actual.handler('item/started',{threadId:'false-thread401',turnId:'false-turn401',item})
    const expected=classifyCodexItemActivity(type,{...item,[field]:redact(value)})
    const observation={surface:type,limit:AGENT_PLAN_ACTIVITY_TARGET_MAX,expected,actual:actual.state.planActivity}
    console.log(JSON.stringify({kind:'P18_TRUNCATED_KNOWN',...observation}))
    if(JSON.stringify(expected)!==JSON.stringify(actual.state.planActivity))failures.push(observation)
  }
  assert.equal(failures.length,0,'same whole redactor must see the admitted credential before an existing projection truncates it: '+JSON.stringify(failures))
})

test('known visible values are redacted before command normalization and query trimming',()=>{
  const key='opaque  r08-key',actual=receiver(key)
  const items=[
    {id:'command-string',type:'commandExecution',command:`echo ${key}`},
    {id:'command-argv',type:'commandExecution',command:['bash','-lc',`echo ${key}`]},
    {id:'command-actions',type:'commandExecution',command:'ignored',commandActions:[{command:`echo ${key}`}]},
  ]
  for(const item of items){
    actual.handler('item/started',{threadId:'false-thread401',item})
    assert.deepEqual(actual.state.planActivity,{kind:'run',target:'echo [REDACTED]'})
    assert.equal(actual.frames.at(-1).params.item,item,'the raw native command record is preserved')
  }
  const queryKey=' opaque-r08-key ',query=receiver(queryKey)
  query.handler('item/started',{threadId:'false-thread401',item:{id:'query',type:'webSearch',query:queryKey}})
  assert.deepEqual(query.state.planActivity,{kind:'web_search',target:'[REDACTED]'})
  const markerCollision=receiver('REDACTED')
  markerCollision.handler('item/started',{threadId:'false-thread401',item:{id:'single-mask',type:'commandExecution',command:'echo REDACTED'}})
  assert.deepEqual(markerCollision.state.planActivity,{kind:'run',target:'echo [REDACTED]'},'known values are applied once rather than re-masking the marker')
})

test('P18 independent normalization: known visible credentials cannot disappear before the redactor sees original text',()=>{
  const failures:unknown[]=[]
  for(const row of [
    {type:'commandExecution',field:'command',key:'opaque  r08-key',value:'echo opaque  r08-key'},
    {type:'webSearch',field:'query',key:' opaque-r08-key ',value:' opaque-r08-key '},
    {type:'commandExecution',field:'command',key:'opaque-r08-key',value:'echo opaque-r08-key'},
  ]){
    const actual=receiver(row.key),item={id:'false-normalize401',type:row.type,[row.field]:row.value}
    actual.handler('item/started',{threadId:'false-thread401',item})
    const beforeNormalize=redactSecretLikeJsonLines(row.value,{knownSecrets:[row.key]})
    const expected=classifyCodexItemActivity(row.type,{...item,[row.field]:beforeNormalize})
    const observation={surface:row.type,key:row.key,originalValue:row.value,expected,actual:actual.state.planActivity}
    console.log(JSON.stringify({kind:'P18_NORMALIZED_KNOWN',...observation}))
    if(JSON.stringify(actual.state.planActivity)!==JSON.stringify(expected))failures.push(observation)
  }
  assert.equal(failures.length,0,'original known credential is present before trim/collapse, and native input must stay raw: '+JSON.stringify(failures))
})
