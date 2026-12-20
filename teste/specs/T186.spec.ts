import { test, expect } from '../fixtures/installed'
import { expectFile, finish, ids, send, writeTask } from '../lib/user-journeys'
import { readExistingConversation } from '../lib/conversation-read'
import { closeAndReopen, robustnessPrerequisites, selectedProject } from './areas/h'

robustnessPrerequisites()

test('T186 @P2 — Close păstrează două ture Codex în aceeași conversație fără duplicări', async ({ app }) => {
  test.setTimeout(360_000)
  const saved = await writeTask(app, 'codex', 'T186', 'h-two-turns.txt')
  const prompt = 'Reply exactly T186_SECOND_REPLY. Do not change files or execute commands.'
  await finish(app, await send(app, saved.workspace, prompt), 'codex')
  const bodies: string[] = []
  for (const article of await app.page.getByTestId(ids.assistantMessage).filter({ visible: true }).all()) {
    bodies.push((await article.getByTestId(ids.assistantBody).allTextContents()).join(' ').replace(/\s+/gu, ' ').trim())
  }
  expect(bodies).toHaveLength(2)
  const meta = await readExistingConversation(app, saved.workspace)
  await closeAndReopen(app)
  await selectedProject(app, saved.workspace)
  const users = app.page.getByTestId(ids.userMessage).filter({ visible: true })
  await expect(users).toHaveCount(2)
  await expect(users.getByText(saved.prompt, { exact: true })).toHaveCount(1)
  await expect(users.getByText(prompt, { exact: true })).toHaveCount(1)
  const replies = app.page.getByTestId(ids.assistantMessage).filter({ visible: true })
  await expect(replies).toHaveCount(2)
  const restored: string[] = []
  for (const article of await replies.all()) {
    restored.push((await article.getByTestId(ids.assistantBody).allTextContents()).join(' ').replace(/\s+/gu, ' ').trim())
  }
  expect(restored).toEqual(bodies)
  expect((await readExistingConversation(app, saved.workspace)).title).toBe(meta.title)
  await expectFile(app, saved.workspace, 'h-two-turns.txt', saved.content)
})
