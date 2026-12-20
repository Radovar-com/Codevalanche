import { test } from '../fixtures/installed'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'
import { expectDegraded, fakeServer, useLocal } from './areas/z-local'

test('T680 @P2 @f:local.server-defect @f:ui.fara-coduri-brute — Serverul local cere login (401): zero modele, mesaj în cuvinte', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'status', status: 401, body: '{"error":"unauthorized"}' })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectDegraded(app, info, 'lmstudio', 'T680')
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale')
    await expectNoRawText(await openSection(app, 'localAi'), 'Modele locale')
  } finally { await server.close() }
})
