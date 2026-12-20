import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T666 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local trimite JSON stricat: zero modele, fără blocaj', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'garbage' })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T666')
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
