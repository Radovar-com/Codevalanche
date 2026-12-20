import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T667 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local nu răspunde deloc: lista de modele revine în câteva secunde', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'hang' })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T667', 12_000)
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
