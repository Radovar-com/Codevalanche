import { test, expect } from '../fixtures/installed'
import { project } from '../lib/user-journeys'
import { readExistingConversation } from '../lib/conversation-read'

test('T035 metadatele conversației se citesc prin contractul nativ al aplicației', { tag: '@P2' }, async ({ app }) => {
  const workspace = await project(app)
  const conversation = await readExistingConversation(app, workspace)
  expect(conversation.title).toBe(workspace.conversationTitle)
})
