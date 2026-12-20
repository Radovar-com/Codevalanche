import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart } from './areas/z-setari'

test('T643 @P2 @f:setari.document — Furnizor API cu secretRef fără nume e refuzat', async ({ app }, info) => {
  const before = await expectRefused(app, info, 'T643', s => ({ ...s, providers: s.providers.map((p: any) => p.providerId === 'openai' ? { ...p, secretRef: { secretName: '' } } : p) }), [400], /secretRef|invalid/u, false)
  await expectUnchangedAfterRestart(app, before)
})
