import { test, expect } from '../fixtures/installed.ts'
import { resolveRunTestProfile } from '../lib/playlist.mjs'
import { credentialReady, openClaudeKeyForm, fillClaudeKeyFromFixture, saveClaudeKeyForm, claudeKeyMetadata } from './areas/credentials.ts'

test.describe('T011 — Cheie API Anthropic dedicată', () => {
  test.beforeEach(async ({}, info) => {
    const profileRoot = process.env.PLAYLIST_PROFILE_ROOT ?? resolveRunTestProfile()
    const ready = await credentialReady(profileRoot, 'claude-key')
    if (!ready) {
      info.annotations.push({ type: 'awaiting-data', description: 'așteaptă cheia API Anthropic dedicată în profilul de test (cheie reală)' })
      test.skip(true, 'așteaptă cheia API Anthropic dedicată în profilul de test (cheie reală)')
    }
  })
  test('T011 @P1 — Cheia Claude dedicată rămâne salvată după redeschidere', {
    annotation: [
      { type: 'expected', description: 'Cheia API Anthropic dedicată este adăugată prin UI; aceeași conexiune, revizie și referință de credential rămân salvate după restart.' },
    ],
  }, async ({ app }, info) => {
    const saved = await app.withPrivateInput(async () => {
      await openClaudeKeyForm(app)
      await fillClaudeKeyFromFixture(app)
      return saveClaudeKeyForm(app)
    })
    expect(saved.saved, 'Inventarul nativ trebuie să confirme cheia salvată.').toBe(true)
    await app.restart()
    const reopened = await claudeKeyMetadata(app, saved.connectionId)
    expect(reopened, 'Conexiunea API adăugată trebuie să existe după redeschidere.').toEqual(saved)
    info.annotations.push({ type: 'observed', description: 'Claude prin cheie API Anthropic dedicată: salvare UI confirmată prin metadate native; aceeași conexiune, revizie și versiune de credential după restart. Autentificarea live a furnizorului nu este afirmată.' })
  })
})
