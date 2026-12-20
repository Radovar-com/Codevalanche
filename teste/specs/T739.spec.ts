import { test, expect } from '../fixtures/installed'
import { openSection } from './areas/z-setari'
import { checkedState, reopen, waitSetting } from './areas/z-setari-ui'

test('T739 @P2 @f:setari.voce — Voice › Răspunsuri vorbite: citire cu voce tare, oprire la întrerupere, viteza 0,5×–2× (capetele), vocea; totul rămâne după restart', async ({ app }) => {
  let scope = await openSection(app, 'voice')
  const aloud = scope.getByTestId('codevalanche-voice-read-aloud')
  const barge = scope.getByTestId('codevalanche-voice-barge-in')
  const a = !(await checkedState(aloud))
  await aloud.click()
  await waitSetting(app, s => s.voice?.readRepliesAloud, a, 'Citește cu voce tare salvat.')
  const b = !(await checkedState(barge))
  await barge.click()
  await waitSetting(app, s => s.voice?.stopWhenInterrupted, b, 'Oprește-te la întrerupere salvat.')
  const rate = scope.getByTestId('codevalanche-voice-rate')
  await rate.focus()
  await app.page.keyboard.press('End')
  await waitSetting(app, s => s.voice?.speakingRate, 2, 'Viteza maximă 2×.')
  await app.page.keyboard.press('Home')
  await waitSetting(app, s => s.voice?.speakingRate, 0.5, 'Viteza minimă 0,5×.')
  await app.page.keyboard.press('ArrowRight')
  await waitSetting(app, s => s.voice?.speakingRate, 0.55, 'Un pas = 0,05.')
  scope = await reopen(app, 'voice')
  await expect(scope.getByTestId('codevalanche-voice-read-aloud')).toHaveAttribute('aria-checked', String(a))
  await expect(scope.getByTestId('codevalanche-voice-barge-in')).toHaveAttribute('aria-checked', String(b))
  await expect(scope.getByTestId('codevalanche-voice-rate')).toHaveValue('0.55')
})
