import {buildAgentHandoffBody,buildAgentHandoffDraft,type AgentHandoffLaunch} from '../agentHandoff.ts'
import {buildAgentHandoffMarkerLine} from '../agentHandoffMarker.ts'
import type {CodevalancheProviderDriverId} from '../../../../lib/ai/providerIdentity.ts'
import type {CodevalancheChatModelOption} from '../codevalancheStudioModelPickerCatalog.ts'
import type {CodevalancheNativePermission} from '../../../../lib/ai/codevalancheNativePermission.ts'
import type {StudioChatPromptDraft} from '../../_state/studioReducer.ts'
import type {AgentChatRunActivity} from './agentChatRunActivity.ts'

/** Uses the same activity, selection, draft and admission owners as ordinary Send. */
export function createAgentHandoffStudioActions(ports:{
 isCurrent:()=>boolean; readActivity:()=>AgentChatRunActivity;isRequestActive:()=>boolean;hasPendingInitialStart:()=>boolean
 conversationId:string;sourceLabel:()=>string;sourceDriver?:()=>CodevalancheProviderDriverId|null;buildId:()=>string;now:()=>string;marker:(from:string,to:string)=>string
 readPermission:(target:CodevalancheChatModelOption)=>Promise<CodevalancheNativePermission|null>
 select:(id:string)=>unknown;patchExecutionContext:(context:AgentHandoffLaunch['executionContext'])=>void
 submit:(draft:StudioChatPromptDraft,target:CodevalancheChatModelOption)=>Promise<boolean>
 /** "Continue in a new thread": a new conversation opens with the reviewed handoff in its message box and the target model chosen. */
 openInNewThread?:(input:{body:string;target:CodevalancheChatModelOption;executionContext:AgentHandoffLaunch['executionContext']})=>Promise<boolean>
}){
 const markerLine=(target:CodevalancheChatModelOption)=>{
  const fromLabel=ports.sourceLabel()
  return buildAgentHandoffMarkerLine({fromLabel,fromDriver:ports.sourceDriver?.()??null,toLabel:target.label,toDriver:target.modelChoice?.driverId??null,text:ports.marker(fromLabel,target.label)})
 }
 const preview=(target:CodevalancheChatModelOption,summary:string,newThread:boolean)=>{
  const marker=newThread?ports.marker(ports.sourceLabel(),target.label):markerLine(target)
  return buildAgentHandoffBody(marker,summary)
 }
 return {
  preview,
  isBusy:()=>ports.readActivity().isRunning||ports.isRequestActive()||ports.hasPendingInitialStart(),
  async start(launch:AgentHandoffLaunch,validate:()=>Promise<void>){
   if(!ports.isCurrent())return false
   const nativePermission=await ports.readPermission(launch.target)
   if(!ports.isCurrent()||!nativePermission)return false
   await validate()
   if(!ports.isCurrent())return false
   const marker=markerLine(launch.target)
   const draft=buildAgentHandoffDraft({...launch,id:ports.buildId(),conversationId:ports.conversationId,createdAt:ports.now(),marker,nativePermission})
   if(launch.reviewedBody!==draft.body)return false
   ports.select(launch.target.id)
   ports.patchExecutionContext(launch.executionContext)
   return ports.submit(draft,launch.target)
  },
  async startInNewThread(launch:AgentHandoffLaunch,validate:()=>Promise<void>){
   if(!ports.isCurrent()||!ports.openInNewThread)return false
   await validate()
   if(!ports.isCurrent())return false
   // The message box shows plain words the person can read and edit, never the transcript tag.
   const body=preview(launch.target,launch.summary,true)
   if(launch.reviewedBody!==body)return false
   return ports.openInNewThread({body,target:launch.target,executionContext:launch.executionContext})
  },
 }
}

export async function readAgentHandoffTargetPermission(input:{workspaceId:string;workspaceRoot:string;target:CodevalancheChatModelOption;resolvePermission:(catalog:import('../../../../lib/ai/codevalancheNativePermission.ts').CodevalancheNativePermissionCatalog)=>CodevalancheNativePermission|null;fetchImpl?:typeof fetch}){
 const {fetchCodevalancheStudioNativePermissionCatalog}=await import('../codevalancheStudioNativePermissionModel.ts')
 const result=await fetchCodevalancheStudioNativePermissionCatalog({workspaceId:input.workspaceId,workspaceRoot:input.workspaceRoot,modelId:input.target.id,fetchImpl:input.fetchImpl,
 harnessId:input.target.modelChoice?.harnessId??null,connectionId:input.target.modelChoice?.harnessConnectionId??input.target.modelChoice?.connectionId??null})
 return result.status==='ready'?input.resolvePermission(result.catalog):null
}
