import '../_helpers/declareTestRuntime.mts'
import '../_helpers/codevalancheTestSandboxIsolate.mts'
import {registerHooks} from 'node:module'
import {mock} from 'node:test'
import assert from 'node:assert/strict'
registerHooks({resolve(s,c,next){if(s.startsWith('@/'))return next(new URL(`../../${s.slice(2)}`,import.meta.url).href,c);return next(s,c)}})
const calls=[]
const record={id:'c',workspaceId:'w',modelId:'model\ud800',reasoningEffort:'effort\udfff',permissionMode:'ask\ud800',updatedAt:'2026-10-29T01:00:00.000Z',lastActivityOrder:'order\ud800',lastRunId:'run\udfff'}
const bind=(file,exports)=>mock.module(new URL(`../../lib/codevalanche/workspace/${file}.ts`,import.meta.url),{namedExports:exports})
bind('workspaceStore',{getCodevalancheWorkspace:async()=>{calls.push('workspace');return{id:'w',tenantId:'local-dev',name:'Raw config',templateId:'general_code_project',rootDir:process.env.FN4_TEST_ROOT}}})
bind('workspaceConversations',{DEFAULT_WORKSPACE_CONVERSATION_ID:'default',applyHarnessGeneratedWorkspaceConversationTitle:async()=>{throw Error('unexpected title mutation')},normalizeConversationId:id=>id?.trim()||'default',getWorkspaceConversation:async()=>{calls.push('record');return record},listWorkspaceConversations:async()=>{throw Error('unexpected conversations list')},touchWorkspaceConversation:async()=>{throw Error('unexpected touch')}})
bind('workspaceConversationEntrySources',{readWorkspaceConversationEntrySources:async()=>{calls.push('sources');return{activity:{entries:[]},agentLoops:{runs:[]},assistantHistory:{turns:[]},readiness:null,persistedMessages:[],canonicalEvidence:{state:'missing'}}}})
bind('workspaceSnapshots',{readWorkspaceSnapshotIndex:async()=>{throw Error('unexpected snapshot read')},readWorkspaceSnapshotDetail:async()=>{throw Error('unexpected snapshot detail')}})
const{buildWorkspaceConversationReport}=await import('../../lib/codevalanche/workspace/workspaceConversation.ts')
const{buildCodevalancheStudioConversationRevision}=await import('../../lib/codevalanche/workspace/workspaceConversationRevision.ts')
const report=await buildWorkspaceConversationReport('w','c',{includeReadinessEntry:false,entryLimit:null})
assert.deepEqual(calls.sort(),['record','sources','workspace'])
process.stdout.write(JSON.stringify({record,modelId:report.modelId,reasoningEffort:report.reasoningEffort,permissionMode:report.permissionMode,revision:buildCodevalancheStudioConversationRevision(record)}))
