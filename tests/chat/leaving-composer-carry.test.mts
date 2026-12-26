/**
 * Audit 23 Nov 2026 (1.1.73.10): in a new project's Coordinator, "+" then
 * typing at once. The address already named New task, the screen still showed
 * the Coordinator's box, so the first words were saved as the Coordinator's
 * draft and New task opened empty over them (teste/drumuri/drum-09 reproduces
 * it on the packaged app: "ciorna scrisa…" became "crisa…").
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { consumePendingLeavingComposerCarry, noteLeavingComposerEdit, readStudioConversationAddressFromSearch, takeLeavingComposerCarry, writePendingLeavingComposerCarry, LEAVING_COMPOSER_CARRY_MAX_AGE_MS } from '../../app/studio/_components/containers/agentChatLeavingComposerCarry.ts'

const coordinator = { workspaceId: 'cws_p', conversationId: 'cwc_coord' }
const newTask = { workspaceId: 'cws_p', conversationId: 'draft-new' }

function typeWhileLeaving(words: string, before = '') {
  let carry = null
  let body = before
  for (const char of words) {
    const next = body + char
    carry = noteLeavingComposerEdit({ previous: carry, bound: coordinator, address: newTask, bodyBefore: body, body: next, nowMs: 1000 })
    body = next
  }
  return carry
}

test('words typed while the box is leaving open in New task, and the Coordinator gets back its text', () => {
  const carry = typeWhileLeaving('ciorna scrisa imediat', 'old note ')
  const taken = takeLeavingComposerCarry({ carry, opened: newTask, openedBody: '', nowMs: 1200 })
  assert.deepEqual(taken, { body: 'ciorna scrisa imediat', source: coordinator, sourceBody: 'old note ' })
})

test('typing in the conversation on screen is never carried', () => {
  assert.equal(noteLeavingComposerEdit({ previous: null, bound: coordinator, address: coordinator, bodyBefore: '', body: 'a', nowMs: 1 }), null)
  assert.equal(noteLeavingComposerEdit({ previous: null, bound: coordinator, address: null, bodyBefore: '', body: 'a', nowMs: 1 }), null)
})

test('a destination with words of its own keeps them; another conversation, or a stale carry, takes nothing', () => {
  const carry = typeWhileLeaving('abc')
  assert.equal(takeLeavingComposerCarry({ carry, opened: newTask, openedBody: 'mine', nowMs: 1100 }), null)
  assert.equal(takeLeavingComposerCarry({ carry, opened: { workspaceId: 'cws_p', conversationId: 'other' }, openedBody: '', nowMs: 1100 }), null)
  assert.equal(takeLeavingComposerCarry({ carry, opened: newTask, openedBody: '', nowMs: 1000 + LEAVING_COMPOSER_CARRY_MAX_AGE_MS + 1 }), null)
})

test('the address is read from the Studio URL', () => {
  assert.deepEqual(readStudioConversationAddressFromSearch('?workspaceId=cws_p&conversationId=draft-new&projectScoped=1'), newTask)
  assert.equal(readStudioConversationAddressFromSearch('?workspaceId=cws_p'), null)
})

test('one slot across boxes: another box opening something else leaves the words for New task', () => {
  writePendingLeavingComposerCarry(typeWhileLeaving('abc'))
  assert.equal(consumePendingLeavingComposerCarry({ workspaceId: 'cws_p', conversationId: 'worker' }, '', 1100), null)
  assert.deepEqual(consumePendingLeavingComposerCarry(newTask, '', 1100)?.body, 'abc')
  assert.equal(consumePendingLeavingComposerCarry(newTask, '', 1100), null)
})

test('the live composer notes edits and New task takes them on opening', () => {
  const container = [
    readFileSync(new URL('../../app/studio/_components/containers/AgentChatContainer.tsx', import.meta.url), 'utf8'),
    readFileSync(new URL('../../app/studio/_components/containers/useAgentChatTranscript.ts', import.meta.url), 'utf8'),
  ].join("\n")
  assert.match(container, /onChangeAgentPrompt=\{\(prompt: string\) => \{\s*noteAgentChatLeavingEdit\(input, /u)
  const box = readFileSync(new URL('../../app/studio/_components/containers/useAgentChatNewTaskBox.ts', import.meta.url), 'utf8')
  assert.match(box, /if \(input\.sideChatModelSource\) return\s*writePendingLeavingComposerCarry\(noteLeavingComposerEdit/u)
  assert.match(container, /takeLeavingComposerCarry: \(openedBody\) =>/u)
  const hydration = readFileSync(new URL('../../app/studio/_components/containers/useAgentChatDraftContinuity.ts', import.meta.url), 'utf8')
  assert.match(hydration, /const shownBody = leaving \? "" : activeDraft\.body[\s\S]*const carried = takeLeavingComposerCarry\?\.\(shownBody\)/u)
})
