import { test, expect } from '../fixtures/installed'
import { openSection, readSettings } from './areas/z-setari'
import { btn, L, reopen } from './areas/z-setari-ui'

const RESUME = L('Resume', 'Reia')

test('T727 @P2 @f:setari.ghid @f:onboarding.pasi — Setup Guide: „Resetează și începe de la capăt” golește pașii și pornește ghidul; după „Mai târziu” butonul devine „Reia” și rămâne așa după restart', async ({ app }) => {
  let scope = await openSection(app, 'setupGuide')
  await scope.getByTestId('codevalanche-setup-guide-reset').click()
  const canvas = app.page.getByTestId('codevalanche-onboarding-canvas')
  await expect(canvas).toBeVisible()
  await expect(canvas.getByTestId('codevalanche-onboarding-rail-welcome')).toHaveAttribute('aria-current', 'step')
  const progress = (await readSettings(app)).settings.onboarding?.progress
  expect(progress?.completedStepIds ?? []).toEqual([])
  expect(progress?.skippedStepIds ?? []).toEqual([])
  // Înainte și înapoi în ghid: Continuă duce la pasul următor, Înapoi revine.
  await canvas.getByTestId('codevalanche-onboarding-continue').click()
  await expect(canvas.getByTestId('codevalanche-onboarding-rail-welcome')).not.toHaveAttribute('aria-current', 'step')
  await canvas.getByTestId('codevalanche-onboarding-back').click()
  await expect(canvas.getByTestId('codevalanche-onboarding-rail-welcome')).toHaveAttribute('aria-current', 'step')
  await canvas.getByTestId('codevalanche-onboarding-resume-later').click()
  await expect(canvas).toHaveCount(0)
  scope = await openSection(app, 'setupGuide')
  await expect(btn(scope, RESUME)).toBeVisible()
  scope = await reopen(app, 'setupGuide')
  await expect(btn(scope, RESUME), 'Starea „Reia” rămâne după restart.').toBeVisible()
  await btn(scope, RESUME).click()
  await expect(canvas).toBeVisible()
  await canvas.getByTestId('codevalanche-onboarding-resume-later').click()
})
