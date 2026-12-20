import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { json } from "node:stream/consumers"
import {mock} from 'node:test'
import {createCodexNotificationHandler,createCodexStartupNoticeFilter} from '../../lib/desktop/codexCliRunNotificationOwner.ts'
import {createCodexRunOutputCoalescer} from '../../lib/desktop/codexCliRunOutputCoalescer.ts'
import {codevalancheAgentPlansEqual,formatCodevalancheAgentPlanEnvelope} from '../../lib/agent/codevalancheAgentPlanEnvelope.ts'
const results=[]
for(const input of await json(process.stdin)){
 mock.timers.enable({apis:['setTimeout','Date'],now:input.baseTimeMs});const events=[],controls=[],paths=new Map(),itemCounts={};const answer={text:'',itemId:null};const state={threadId:input.initialThreadId??null,turnId:null,planSteps:[],planCurrentStepId:null,activePlanActivityItemId:null,planActivity:null,assistantMessage:'',attachmentAcknowledged:true,usage:null,contextWindow:null,terminalSettled:false};let lastPlan=null
 const emit={started(){},stdout:text=>events.push({kind:'stdout',text}),stderr(){},evidence:entry=>events.push({kind:'evidence',entry}),approvalRequested(){},exited(){}}
 const batch=createCodexRunOutputCoalescer({emit,streamedAnswer:answer,knownSecrets:input.known??[],onEvidence(){},onError:error=>{throw error},storeGeneratedImage:()=>({ok:false,reason:'not_configured'})})
 const emitPlan=()=>{const candidate={steps:state.planSteps,currentStepId:state.planCurrentStepId,activity:state.planActivity};if(codevalancheAgentPlansEqual(candidate,lastPlan))return;lastPlan=structuredClone(candidate);emit.stdout(formatCodevalancheAgentPlanEnvelope({source:'codex_app_server',planId:'codex_plan',...candidate,updatedAt:new Date().toISOString()}))}
 // The native contract emits only prefill state transitions. The retained
 // callback is idempotent (clearing an absent timer does nothing); retain the
 // full protocol/text/semantic oracle and model that explicit control state.
 let prefillState=null
 const prefill=waiting=>{if(prefillState===waiting)return;prefillState=waiting;controls.push({kind:waiting?'prefill_started':'prefill_stopped'})}
 const handler=createCodexNotificationHandler({apiKey:null,knownSecrets:input.known??[],startupNotices:createCodexStartupNoticeFilter({workspaceId:"",conversationId:""}),pendingFileChangePaths:paths,readNestedId:v=>v&&typeof v==='object'&&typeof v.id==='string'?v.id:null,emitProtocolEvent:(method,params)=>batch.push(method,params),observePluginMcpStartup(){},startPrefillWaiting:()=>prefill(true),stopPrefillWaiting:()=>prefill(false),emitAgentPlan:emitPlan,itemCounts,emitSteerPickups(){},attachments:[],hasExactAttachmentAcknowledgement:()=>true,steerPickups:{noteTurnEnded(){}},selectedModelId:input.model,choice:{connectionId:input.connection},readLocalEngineContextWindow:()=>null,credentialRoute:'vendor_api',usageEnv:{},signInScope:null,observedRateLimitWindows:{current:[]},onTokenUsage:value=>controls.push({kind:'token_usage',value}),onTransportError:value=>controls.push({kind:'transport_error',value}),terminalResolve:value=>controls.push({kind:'terminal',value})},state)
 let now=0;for(const event of input.notifications){mock.timers.tick(event.at-now);now=event.at;handler(event.method,event.params)}batch.finish();const safe=batch.safeAnswer();batch.dispose();results.push({events,controls,state,itemCounts,paths:[...paths.entries()],raw:answer.text,safe});mock.timers.reset()
}
process.stdout.write(JSON.stringify(results))
