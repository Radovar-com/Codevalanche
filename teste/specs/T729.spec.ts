import { test, expect } from '../fixtures/installed'
import path from 'node:path'
import { api } from '../lib/user-journeys'
import { evidence } from './areas/z-comun'
import { openSection, readSettings } from './areas/z-setari'
import { L } from './areas/z-setari-ui'

const inside = (root: string, p: string) => { const rel = path.win32.relative(path.win32.resolve(root), path.win32.resolve(p)); return rel !== '' && !rel.startsWith('..') && !path.win32.isAbsolute(rel) }

test('T729 @P2 @f:setari.despre @f:setari.restaurare — Resetare sigură: previzualizarea șterge doar din profilul aplicației, păstrează modelele; „Aplică” rămâne blocat fără bifă (nu se apasă niciodată)', async ({ app }, info) => {
  const scope = await openSection(app, 'about')
  const before = await readSettings(app)
  const previewBtn = scope.locator('[data-action="preview-safe-reset"]')
  test.skip(!(await previewBtn.isEnabled()), 'Resetarea sigură nu e disponibilă în această versiune.')
  await previewBtn.click()
  await expect(scope.getByText(L('Will remove', 'Se va elimina'))).toBeVisible({ timeout: 30_000 })
  const plan = await app.page.evaluate(() => (window as any).codevalancheDesktop.safeReset.preview())
  await evidence(info, 'plan-resetare', { targets: plan?.targets?.length, preserved: plan?.preserved?.length, refused: plan?.refused?.length })
  const targets: { path: string }[] = plan?.plan?.targets ?? plan?.targets ?? []
  expect(targets.length).toBeGreaterThan(0)
  const roots = [app.profileRoot, ...((await api(app, '/api/codevalanche/workspaces')).workspaces as any[]).map(w => String(w.rootDir))]
  for (const t of targets) {
    expect(roots.some(r => inside(r, t.path)), `„${t.path}” trebuie să fie în profilul aplicației sau într-un proiect înregistrat, nu în alt loc de pe PC.`).toBe(true)
    expect(t.path, 'Fișierele de modele locale nu se șterg.').not.toMatch(/codevalanche-models|\.gguf$/iu)
    expect(t.path, 'Folderul utilizatorului nu e țintă.').not.toMatch(/^[A-Z]:\\Users\\[^\\]+\\?$/iu)
  }
  const apply = scope.locator('[data-action="apply-safe-reset"]')
  const confirm = scope.locator('[data-action="confirm-safe-reset-plan"]')
  await expect(apply, 'Fără bifă, „Aplică” e blocat.').toBeDisabled()
  await confirm.check()
  await expect(apply).toBeEnabled()
  await confirm.uncheck()
  await expect(apply).toBeDisabled()
  // Nimic nu s-a schimbat doar din previzualizare.
  expect((await readSettings(app)).revision).toBe(before.revision)
})
