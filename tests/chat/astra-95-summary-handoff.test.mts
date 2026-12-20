import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodevalancheStudioNewChatRequestedHandler, CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT } from '../../app/studio/_components/codevalancheStudioNewChatEvent.ts'

test('new summary draft crosses the existing new-chat event without sending or changing another workspace',()=>{
  const snapshot={workspaceId:'w',modelId:'codex:one'} as never
  const writes:unknown[]=[]
  const handler=createCodevalancheStudioNewChatRequestedHandler({readLatestSnapshot:()=>snapshot,persistLatestSnapshot:(value,body)=>writes.push([value,body])})
  handler(new CustomEvent(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,{detail:{workspaceId:'other',summaryDraft:'wrong'}}))
  assert.deepEqual(writes,[])
  handler(new CustomEvent(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT,{detail:{workspaceId:'w',summaryDraft:'Actual excerpts\nUnsent request'}}))
  assert.deepEqual(writes,[[snapshot,'Actual excerpts\nUnsent request']])
})
