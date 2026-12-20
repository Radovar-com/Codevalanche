import { test } from '../fixtures/installed'
import { expectCorrected, expectPersisted, patchBlock, writeChange } from './areas/z-setari'

test('T649 @P2 @f:setari.git @f:setari.document — Terminal: shell necunoscut și istoric nepermis sunt corectate; valorile bune rămân', async ({ app }, info) => {
  await expectCorrected(app, info, 'terminal', { integratedShell: 'fish' }, { integratedShell: 'auto' })
  await expectCorrected(app, info, 'terminal', { scrollbackLines: 7777 }, { scrollbackLines: 10000 })
  await expectCorrected(app, info, 'terminal', { cursorStyle: 'triangle' }, { cursorStyle: 'block' })
  await writeChange(app, patchBlock('terminal', { integratedShell: 'powershell', scrollbackLines: 50000, cursorStyle: 'bar' }))
  await expectPersisted(app, 'terminal', { integratedShell: 'powershell', scrollbackLines: 50000, cursorStyle: 'bar' })
})
