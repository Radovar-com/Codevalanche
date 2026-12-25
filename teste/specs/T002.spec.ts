import { test, expect } from '../fixtures/installed.ts'
import { resolveRunTestProfile } from '../lib/playlist.mjs'
import { credentialReady, manualAccountMode, signInDedicatedAccount } from './areas/credentials.ts'

test.describe('T002 — Cont dedicat', () => {
  test.beforeEach(async ({}, info) => {
    const root = process.env.PLAYLIST_PROFILE_ROOT ?? resolveRunTestProfile()
    const manual = await manualAccountMode(root)
    if (manual) {
      const reason = manual.current ? 'Google: login verificat manual pe acest EXE, la alegerea lui Maintainer; nu este PASS automat.' : 'Google: verificare manuală necesară pentru acest EXE; nu este PASS automat.'
      info.annotations.push({ type: 'manual-check', description: reason })
      test.skip(true, reason)
    }
    const ready = await credentialReady(root, 'account')
    if (!ready) {
      info.annotations.push({ type: 'awaiting-data', description: 'așteaptă contul Google real dedicat testelor în profilul de test (login real)' })
      test.skip(true, 'așteaptă contul Google real dedicat testelor în profilul de test (login real)')
    }
  })
  test('T002 @P1 — Conectare cu un cont real dedicat testelor', {
    annotation: [
      { type: 'expected', description: 'Guest deschide Sign in; contul dedicat este confirmat nativ și sesiunea persistă după restart.' },
    ],
  }, async ({ app }, info) => {
    expect((await app.pulse()).loggedIn, 'Profilul live resetat trebuie să înceapă fără cont conectat.').toBe(false)
    await signInDedicatedAccount(app)
    expect((await app.pulse()).loggedIn, 'Autentificarea trebuie confirmată de autoritatea nativă.').toBe(true)
    await app.restart()
    expect((await app.pulse()).loggedIn, 'Sesiunea dedicată trebuie păstrată după redeschidere.').toBe(true)
    info.annotations.push({ type: 'observed', description: 'Guest → Sign in real → loggedIn nativ; sesiunea dedicată rămâne conectată după restart. Fără date de cont în dovezi.' })
  })
})
