import { test, expect } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection, tab } from './areas/z-setari'

const SLIDES: Record<string, string> = { privacy: 'welcome', providers: 'models', local_ai: 'models', project: 'project', first_task: 'task' }

test('T726 @P2 @f:setari.ghid @f:onboarding.pasi — Setup Guide: „Verifică din nou” recitește fără eroare; fiecare buton „→” deschide pasul corect, „Mai târziu” întoarce în Setări', async ({ app }) => {
  let scope = await openSection(app, 'setupGuide')
  const summary = scope.getByTestId('codevalanche-setup-guide-summary')
  await expect(summary).toBeVisible()
  await expectNoRawText(scope, 'Setup Guide')
  const recheck = scope.getByTestId('codevalanche-setup-guide-recheck')
  await recheck.click()
  await expect(recheck).toBeEnabled({ timeout: 30_000 })
  await expect(scope.getByTestId('codevalanche-setup-guide-record-error')).toHaveCount(0)
  // Dublu-clic pe „Verifică din nou”: o singură verificare, fără eroare.
  await recheck.dblclick()
  await expect(recheck).toBeEnabled({ timeout: 30_000 })
  await expectNoRawText(scope, 'Setup Guide după reverificare')
  for (const [step, slide] of Object.entries(SLIDES)) {
    const open = scope.getByTestId(`codevalanche-setup-guide-open-${step}`)
    if (!(await open.count())) continue // rândul lipsește când pasul nu se aplică acestui PC
    await open.click()
    const canvas = app.page.getByTestId('codevalanche-onboarding-canvas')
    await expect(canvas).toBeVisible()
    await expect(canvas.getByTestId(`codevalanche-onboarding-rail-${slide}`), `${step} deschide pasul ${slide}`).toHaveAttribute('aria-current', 'step')
    await expectNoRawText(canvas, `ghidul la pasul ${slide}`)
    await canvas.getByTestId('codevalanche-onboarding-resume-later').click()
    await expect(canvas).toHaveCount(0)
    await expect(tab(app, 'setupGuide'), 'Ghidul întoarce în Setări › Setup Guide.').toHaveAttribute('aria-current', 'page')
    scope = await openSection(app, 'setupGuide')
  }
})
