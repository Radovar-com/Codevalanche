import { test } from '../fixtures/installed'
import { expectRefused, expectUnchangedAfterRestart, patchProvider } from './areas/z-setari'

test('T638 @P2 @f:setari.document @f:local.adresa-refuz — LM Studio cu ftp://, cu adresă din rețea sau cu nume de server extern e refuzat', async ({ app }, info) => {
  let before
  for (const url of ['ftp://127.0.0.1:1234/v1', 'http://192.168.1.10:1234/v1', 'https://exemplu.ro/v1', 'javascript:alert(1)']) {
    before = await expectRefused(app, info, `T638 ${url}`, patchProvider('lmstudio', { enabled: true, baseUrlOverride: url }), [400], /endpoint override/u)
  }
  await expectUnchangedAfterRestart(app, before!)
})
