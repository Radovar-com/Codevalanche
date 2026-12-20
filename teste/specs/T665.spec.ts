import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T665 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local răspunde 500: zero modele, starea nu spune „gata”, pe ecran nu apar coduri', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'status', status: 500 })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T665')
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
