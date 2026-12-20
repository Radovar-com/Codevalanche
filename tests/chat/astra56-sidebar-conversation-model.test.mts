import assert from 'node:assert/strict'
import test from 'node:test'
import {registerRepositoryImportResolution} from '../_helpers/sessionTestHelpers.mts'
registerRepositoryImportResolution()
const {buildSidebarConversationUniverse}=await import('../../app/studio/_components/codevalancheStudioSidebarConversationModel.ts')
test('conversation model uses loaded summaries over navigation seed, preserves source order and skips unknown workspaces',()=>{
 const workspaces=[{id:'a'},{id:'b'},{id:'c'}],seed=[{id:'seed'}],loaded={a:[],b:[{id:'b2'},{id:'b1'}],unknown:[{id:'ghost'}]}
 assert.deepEqual(buildSidebarConversationUniverse({workspaces,conversationsByWorkspace:loaded,selectedWorkspaceId:'a',conversations:seed} as any).map(e=>[e.workspace.id,e.conversation.id]),[['b','b2'],['b','b1']])
 assert.deepEqual(buildSidebarConversationUniverse({workspaces,conversationsByWorkspace:{},selectedWorkspaceId:'a',conversations:seed} as any).map(e=>e.conversation.id),['seed'])
 assert.equal(loaded.b.length,2)
})
