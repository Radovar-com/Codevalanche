import { test, expect } from '../fixtures/installed'
import { expectCorrected, expectPersisted, openSection, patchBlock, writeChange } from './areas/z-setari'

test('T653 @P2 @f:setari.energie @f:setari.document — „Ține PC-ul treaz” pornit rămâne după restart; „da” ca text nu îl pornește', async ({ app }, info) => {
  await expectCorrected(app, info, 'power', { keepAwakeDuringActiveTasks: 'da' }, { keepAwakeDuringActiveTasks: false })
  await writeChange(app, patchBlock('power', { keepAwakeDuringActiveTasks: true }))
  await expectPersisted(app, 'power', { keepAwakeDuringActiveTasks: true })
  const scope = await openSection(app, 'power')
  await expect(scope.getByRole('switch', { checked: true }).or(scope.getByRole('checkbox', { checked: true })).first()).toBeVisible()
})
