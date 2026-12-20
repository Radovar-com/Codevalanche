import { test, expect } from '../fixtures/installed'
import { api, ids, readRun } from '../lib/user-journeys'
import { getCodevalancheAgentRunHistory } from '../../lib/agent/codevalancheAgentProtocolClient'
import { prepare, exactReply, route, report, raw } from './areas/i'

test('T204 @P2 — Side chat Claude trimite cu modelul valid moștenit și păstrează părintele', async ({ app }) => {
  test.setTimeout(360_000)
  const w = await prepare(app, 'claude-code', 'T204')
  await exactReply(app, w, 'claude-code', 'PARENT_T204')
  const before = (await api(app, `${route(w)}/conversations`)).conversations
  await app.page.getByTestId('codevalanche-pane-bar-chat').click()
  const side = app.page.getByTestId('codevalanche-studio-side-chat')
  await expect(side.getByTestId(ids.composer).locator('textarea')).toBeVisible()
  let child: any
  await expect.poll(async () => {
    child = (await api(app, `${route(w)}/conversations`)).conversations.find((row: any) => !before.some((old: any) => old.id === row.id) && row.sideChat && row.forkedFromConversationId === w.conversationId)
    return child?.id ?? ''
  }).not.toBe('')
  expect(child.workspaceId).toBe(w.id)
  await side.getByTestId(ids.composer).locator('textarea').fill('Reply exactly CHILD_T204. Do not use tools or modify files.')
  await expect(side.getByTestId(ids.send)).toBeEnabled()
  await side.getByTestId(ids.send).click()
  let runId = ''
  await expect.poll(async () => {
    const history = await getCodevalancheAgentRunHistory({ workspaceRoot: w.rootDir, fetchImpl: async target => {
      const reply = await raw(app, target)
      return { ok: reply.ok, json: async () => reply.body }
    } })
    expect(history.ok).toBe(true)
    const runs = history.runs.filter(row => row.conversationId === child.id && row.workspaceId === w.id)
    expect(runs.length).toBeLessThanOrEqual(1)
    runId = runs[0]?.runId ?? ''
    return runId
  }, { timeout: 45_000 }).not.toBe('')
  await expect.poll(async () => (await readRun(app, runId)).state?.status, { timeout: 150_000 }).toBe('finished')
  expect((await readRun(app, runId)).state?.engine?.modelChoice?.harnessId).toBe('claude-code')
  await expect(side.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText('CHILD_T204')
  expect((await report(app, { ...w, conversationId: child.id })).filter(row => row.kind === 'agent' && row.body.trim() === 'CHILD_T204')).toHaveLength(1)
  expect((await report(app, w)).some(row => row.body.includes('CHILD_T204'))).toBe(false)
})
