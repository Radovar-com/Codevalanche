import { test, expect } from '../fixtures/installed'
import { codeOf, evidence } from './areas/z-comun'
import { patchProvider, putSettings, readSettings } from './areas/z-setari'
import { expectLocalIds, fakeServer, model } from './areas/z-local'

test('T674 @P2 @f:local.adresa-refuz — Adresă locală cu utilizator și parolă în ea: aplicația nu o folosește și nu trimite parola', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'models', data: [model('nu-trebuie-citit')] })
  try {
    const url = `http://utilizator:parola@127.0.0.1:${server.port}/v1`
    const before = await readSettings(app)
    const r = await putSettings(app, patchProvider('lmstudio', { enabled: true, baseUrlOverride: url })(before.settings), before.revision)
    await evidence(info, 'scriere', { url, status: r.status, error: codeOf(r.data) })
    if (r.status === 200) await expectLocalIds(app, 'lmstudio', [], 20_000)
    else expect([400, 409]).toContain(r.status)
    expect(server.requests, 'Aplicația nu are voie să trimită cererea la o adresă respinsă.').toHaveLength(0)
  } finally { await server.close() }
})
