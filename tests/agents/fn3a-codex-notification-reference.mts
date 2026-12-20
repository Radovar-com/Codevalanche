import "../_helpers/codevalancheTestSandboxIsolate.mts"
import { json } from "node:stream/consumers"
import {createCodexNotificationHandler} from '../../lib/desktop/codexCliRunNotificationOwner.ts'
const recordings=await json(process.stdin),results=[]
for(const input of recordings){
 const recording=Array.isArray(input)?input:input.events
 const actions=[]
 const state={threadId:null,turnId:null,planSteps:[],planCurrentStepId:null,activePlanActivityItemId:null,planActivity:null,assistantMessage:'',attachmentAcknowledged:true,usage:null,contextWindow:null,terminalSettled:false}
 const itemCounts={};const paths=new Map()
 const plan=()=>actions.push({kind:'plan',steps:structuredClone(state.planSteps),currentStepId:state.planCurrentStepId,activity:structuredClone(state.planActivity)})
 // The native contract emits only prefill state transitions. The retained
 // callback is idempotent (clearing an absent timer does nothing); retain the
 // full protocol/text/semantic oracle and model that explicit control state.
 let prefillState=null
 const prefill=waiting=>{if(prefillState===waiting)return;prefillState=waiting;actions.push({kind:waiting?'prefill_started':'prefill_stopped'})}
 const handler=createCodexNotificationHandler({apiKey:null,knownSecrets:input.known??[],pendingFileChangePaths:paths,readNestedId:v=>v&&typeof v==='object'&&typeof v.id==='string'?v.id:null,
 emitProtocolEvent:(method,params)=>actions.push({kind:'protocol_event',method,params:params??null}),observePluginMcpStartup:()=>{},startPrefillWaiting:()=>prefill(true),stopPrefillWaiting:()=>prefill(false),emitAgentPlan:plan,itemCounts,emitSteerPickups:()=>{},attachments:[],hasExactAttachmentAcknowledgement:()=>true,steerPickups:{noteTurnEnded(){}},selectedModelId:'model',choice:{connectionId:'connection'},readLocalEngineContextWindow:()=>null,credentialRoute:'vendor_api',usageEnv:{},signInScope:null,observedRateLimitWindows:{current:[]},onTokenUsage:value=>actions.push({kind:'token_usage',value}),onTransportError:value=>actions.push({kind:'transport_error',value}),terminalResolve:value=>actions.push({kind:'terminal',value})},state)
 for(const event of recording)handler(event.method,event.params)
 results.push({actions,state,itemCounts,paths:[...paths.entries()]})
}
process.stdout.write(JSON.stringify(results))
