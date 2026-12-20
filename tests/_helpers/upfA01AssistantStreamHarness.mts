import {registerRepositoryImportResolution} from './sessionTestHelpers.mts'
import type {CodevalancheAgentEvent} from '../../lib/agent/codevalancheAgentPlatformKernel.ts'

/** Exercise the real chat handler/reducer; only producer transport is scripted. */
export async function drawScriptedAssistantChunks(chunks:readonly string[]):Promise<string>{
  registerRepositoryImportResolution()
  const {createInitialStudioState,studioReducer}=await import('../../app/studio/_state/studioReducer.ts')
  const {applyAgentChatDesktopProtocolStreamEvent,createAgentChatHarnessTelemetry}=await import('../../app/studio/_components/containers/agentChatRunEventHandlers.ts')
  let state=studioReducer(createInitialStudioState({previewSession:null}),{type:'chat/addLocalEntries',entries:[{id:'assistant-stream',role:'assistant',title:'Assistant',body:'',createdAt:'2026-10-15T05:00:00Z',modelId:'fixture:model',status:'thinking'}]})
  const telemetry=createAgentChatHarnessTelemetry()
  chunks.forEach((chunk,index)=>applyAgentChatDesktopProtocolStreamEvent({conversationKey:'ws:conv',assistantEntryId:'assistant-stream',telemetry,event:{v:1,runId:'run-scripted',seq:index+1,ts:'2026-10-15T05:00:00Z',payloadV:1,kind:'tool.stdout',payload:{toolCallId:'tool',capabilityId:'external_agent.run',providerId:'external-agent',chunk}} as CodevalancheAgentEvent,
    getConversationChatState:()=>state.chat,dispatchChatActionForConversation:(_key,action)=>{state=studioReducer(state,action)}}))
  return state.chat.localEntries.find(entry=>entry.id==='assistant-stream')?.body??''
}
