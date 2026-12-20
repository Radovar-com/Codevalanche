import { test, expect } from '../fixtures/installed'
import { api, freshConversation } from '../lib/user-journeys'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { btn, L, reopen } from './areas/z-setari-ui'

async function archived(app: any, code: string) {
  const w = await freshConversation(app, 'codex', code)
  await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/conversations/${encodeURIComponent(w.conversationId)}`, 'PATCH', { archived: true })
  return w
}
const isActive = async (app: any, w: any) => ((await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/conversations`)).conversations as any[])
  .some(c => c.id === w.conversationId && c.archived !== true)

test('T745 @P2 @f:setari.arhiva — Archived chats: căutare (cu și fără rezultat), Dezarhivează unul, selecție multiplă, Șterge definitiv cu Anulează / confirmare', async ({ app }) => {
  const tag = `T745-${Date.now() % 100000}`
  const a = await archived(app, `${tag}-a`), b = await archived(app, `${tag}-b`), c = await archived(app, `${tag}-c`)
  let scope = await openSection(app, 'archive')
  const search = scope.getByRole('searchbox', { name: L('Search archived conversations', 'Caută în conversațiile arhivate') })
    .or(scope.getByLabel(L('Search archived conversations', 'Caută în conversațiile arhivate'))).first()
  await search.fill('zzqx-nu-exista-🙂')
  await expect(scope.getByText(L('No archived conversations match your search.', 'Nicio conversație arhivată nu corespunde căutării tale.'))).toBeVisible()
  await search.fill(tag)
  const rows = scope.locator('article')
  await expect(rows).toHaveCount(3)
  // Dezarhivează unul → dispare din listă și revine în proiect.
  await btn(rows.filter({ hasText: a.conversationTitle }), L('Unarchive', 'Dezarhivează')).click()
  await expect(rows).toHaveCount(2)
  await expect.poll(() => isActive(app, a), { message: 'Conversația dezarhivată apare din nou în proiect.' }).toBe(true)
  // Selecție multiplă + Șterge → Anulează nu șterge nimic.
  await rows.filter({ hasText: b.conversationTitle }).getByRole('checkbox').check()
  await rows.filter({ hasText: c.conversationTitle }).getByRole('checkbox').check()
  await btn(scope, L('Delete selected', 'Șterge cele selectate')).click()
  await btn(app.page.getByRole('dialog'), L('Cancel', 'Anulează')).click()
  await expect(rows).toHaveCount(2)
  // Confirmare → ambele dispar, rămâne așa după restart.
  await btn(scope, L('Delete selected', 'Șterge cele selectate')).click()
  await btn(app.page.getByRole('dialog'), L('Delete', 'Șterge')).click()
  await expect(rows).toHaveCount(0)
  scope = await reopen(app, 'archive')
  const s2 = scope.getByRole('searchbox', { name: L('Search archived conversations', 'Caută în conversațiile arhivate') })
    .or(scope.getByLabel(L('Search archived conversations', 'Caută în conversațiile arhivate'))).first()
  await s2.fill(tag)
  await expect(scope.locator('article')).toHaveCount(0)
  await expectNoRawText(scope, 'Archived chats după ștergere')
})
