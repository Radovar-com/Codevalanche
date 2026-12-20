import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, readSettings, writeChange } from './areas/z-setari'
import { btn, flip, L, reopen, waitSetting } from './areas/z-setari-ui'

const SOUNDS = L('Sounds', 'Sunete')
const CLEAR = L('Clear the play record', 'Șterge istoricul jocurilor')

test('T719 @P2 @f:setari.companion — Companion: Sunete pornit/oprit rămâne; istoricul jocurilor arată cifrele corecte și se șterge doar pentru personajul ales', async ({ app }) => {
  await writeChange(app, patchBlock('companion', { petId: 'hoot', scores: [
    { petId: 'hoot', gameId: 'rps', plays: 3, wins: 2, best: 0, streak: 1, bestStreak: 2 },
    // wins > plays: aplicația trebuie să-l corecteze la plays (2), nu să afișeze 9.
    { petId: 'hoot', gameId: 'memory', plays: 2, wins: 9, best: 5, streak: 0, bestStreak: 0 },
    { petId: 'ember', gameId: 'rps', plays: 7, wins: 1, best: 0, streak: 0, bestStreak: 1 },
  ] }))
  let scope = await openSection(app, 'companion')
  await expect(scope.getByText(L('5 rounds, 4 won, best streak 2.', '5 runde, 4 câștigate, cea mai bună serie 2.'))).toBeVisible()
  const sounds = await flip(app, scope, SOUNDS, s => s.companion?.sounds)
  await btn(scope, CLEAR).click()
  await waitSetting(app, s => (s.companion?.scores ?? []).filter((r: any) => r.petId === 'hoot').length, 0, 'Istoricul lui hoot șters.')
  const left = (await readSettings(app)).settings.companion.scores
  expect(left, 'Istoricul altui personaj rămâne neatins.').toEqual([expect.objectContaining({ petId: 'ember', plays: 7, wins: 1 })])
  await expect(btn(scope, CLEAR), 'Fără nimic de șters, butonul dispare (nu e gri).').toHaveCount(0)
  await expect(scope.getByText(L('Nothing played yet.', 'Nimic jucat încă.'))).toBeVisible()
  scope = await reopen(app, 'companion')
  await expect(scope.getByRole('switch', { name: SOUNDS })).toHaveAttribute('aria-checked', String(sounds))
  await expect(scope.getByText(L('Nothing played yet.', 'Nimic jucat încă.'))).toBeVisible()
})
