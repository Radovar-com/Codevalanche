import { expect } from '@playwright/test'
import { api, type BaselineProject, type JourneyApp } from './user-journeys'

/** Resolve metadata through the production sidebar's existing conversation list. */
export async function readExistingConversation(app: JourneyApp, workspace: BaselineProject) {
  const answer = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations?archived=include`)
  expect(Array.isArray(answer.conversations)).toBe(true)
  const conversation = answer.conversations.find((row: { id: string }) => row.id === workspace.conversationId)
  expect(conversation, 'Conversația salvată trebuie să existe în lista reală a proiectului.').toBeDefined()
  expect(conversation.workspaceId).toBe(workspace.id)
  expect(typeof conversation.title).toBe('string')
  return conversation
}
