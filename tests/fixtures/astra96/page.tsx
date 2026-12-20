'use client'
import {useEffect,useState} from 'react'
import {CodevalancheAgentHandoff} from '@/app/studio/_components/CodevalancheAgentHandoff'
import {buildAgentHandoffDraft,listAgentHandoffTargets} from '@/app/studio/_components/agentHandoff'
import {installCodevalancheLocalizationSource,refreshCodevalancheLocalization} from '@/lib/localization/codevalancheLocalizationRuntime'
import type {CodevalancheChatModelOption} from '@/app/studio/_components/codevalancheStudioModelPickerCatalog'
const option=(harnessId:'codex'|'claude-code',label:string):CodevalancheChatModelOption=>({id:`${harnessId}:test-model`,label,providerStatus:'ready',modelChoice:{connectionId:`test-${harnessId}`,driverId:harnessId==='codex'?'codex':'anthropic-cli',modelId:'test-model',harnessId},harnessAvailability:[{harnessId,executable:true,reason:null}]})
export default function Proof(){
 const [ready,setReady]=useState(false)
 const [current,setCurrent]=useState(option('codex','Codex'))
 const [prompts,setPrompts]=useState<string[]>([])
 useEffect(()=>{
  const query=new URLSearchParams(location.search);const locale=query.get('locale')??'en'
  void import('@/lib/ui/codevalancheAppearanceRuntime').then(appearance=>appearance.setCodevalancheAppearancePreference(query.get('theme')==='dark'?'dark':'light'))
  const uninstall=installCodevalancheLocalizationSource(async()=>({settings:{uiLocale:locale as 'en',timeFormat:'system'},writable:false}))
  void refreshCodevalancheLocalization({invalidate:true}).then(()=>setReady(true))
  return uninstall
 },[])
 return <main data-ready={String(ready)} data-targets={listAgentHandoffTargets([option('codex','Codex'),option('claude-code','Claude Code')],current).length} className="min-h-screen bg-[var(--ui-bg-page)] p-8 text-[var(--ui-text-primary)]">
  <p className="mb-8 text-sm">UI test fixture · no provider started</p>
  {ready&&<CodevalancheAgentHandoff workspaceId="test-workspace" conversationId="test-conversation" current={current} options={[option('codex','Codex'),option('claude-code','Claude Code')]} isCurrent={()=>true} isBusy={()=>false} hasDraft={()=>false} stop={async()=>{}} start={async launch=>{
   const draft=buildAgentHandoffDraft({...launch,id:crypto.randomUUID(),createdAt:new Date().toISOString(),conversationId:'test-conversation',marker:`${current.label} → ${launch.target.label}`,nativePermission:{contractId:'codex',value:'codevalanche:harness-default',native:{permissions:'codevalanche:harness-default'}}})
   setPrompts(p=>[...p,draft.body]);setCurrent(launch.target);return true
  }}/>}
  <output data-testid="handoff-prompts">{JSON.stringify(prompts)}</output>
 </main>
}
