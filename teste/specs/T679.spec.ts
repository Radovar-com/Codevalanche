import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T679 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local trimite o listă JSON, nu un obiect: zero modele, fără cădere', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'json', body: [ { id: 'x' } ] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T679')
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
