import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T669 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local trimite 9 MB: răspunsul e refuzat, aplicația nu îngheață', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'huge', bytes: 9 * 1024 * 1024 })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T669', 15_000)
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
