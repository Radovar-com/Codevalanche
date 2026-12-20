import { test, expect } from '../fixtures/installed'
import { source, openSide, tabs, sideInput, conversations } from './areas/d'

test('T103 @P2 — Două taburi side chat păstrează ordinea și ciornele proprii', async ({ app }) => {
  test.setTimeout(240_000)
  const { w } = await source(app, 'T103')
  const first = await openSide(app, w)
  await sideInput(app).fill('T103_FIRST')
  async function captureOwnDrafts(phase: string, owners: string[]) {
    const draftBodies = await app.page.evaluate(owners => owners.map((id, index) => ({
      slot: index + 1,
      drafts: Object.keys(localStorage).filter(key => key.startsWith('codevalanche-studio:composer-draft:v2:') && key.endsWith(':' + encodeURIComponent(id)))
        .map(key => { const value = JSON.parse(localStorage.getItem(key)!); return { body: value.body, nestedBody: value.draft?.body, updatedAt: value.updatedAt } }),
    })), owners)
    await test.info().attach('Ciorne proprii ' + phase, { body: Buffer.from(JSON.stringify(draftBodies)), contentType: 'application/json' })
  }
  await captureOwnDrafts('prima', [first.conversationId])
  const second = await openSide(app, w, true)
  expect(second.conversationId).not.toBe(first.conversationId)
  await sideInput(app).fill('T103_SECOND')
  await captureOwnDrafts('ambele', [first.conversationId, second.conversationId])
  await expect(tabs(app)).toHaveCount(2)
  await expect(tabs(app).nth(1)).toHaveAttribute('aria-selected', 'true')
  await tabs(app).nth(0).click()
  await captureOwnDrafts('revenire', [first.conversationId, second.conversationId])
  await expect(sideInput(app)).toHaveValue('T103_FIRST')
  await tabs(app).nth(1).click()
  await expect(sideInput(app)).toHaveValue('T103_SECOND')
  const rows = (await conversations(app, w)).filter(row => [first.conversationId, second.conversationId].includes(row.id))
  expect(rows).toHaveLength(2)
  expect(rows.every(row => row.forkedFromConversationId === w.conversationId)).toBe(true)
})
