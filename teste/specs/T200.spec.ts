import { test } from '../fixtures/installed'

// The current update rehearsal probes personal profiles/registry by default;
// install-rehearsal only accepts empty targets. Neither is an owned upgrade
// fixture. Never run an arbitrary installer in response to an environment flag.
test.skip(true, 'În așteptare: lipsesc două versiuni rehearsal semnate/receipted și un fixture update-over-old cu țintă, profil și identitate uninstall exclusiv de test. Nu se lansează installer; skip nu este PASS.')

test('T200 @P3 — Update peste versiunea veche păstrează datele numai în instalarea deținută', async () => {
  throw new Error('Fixture absent: upgrade-ul cere receipt verificat al ambelor versiuni, destinație deținută, profil separat, dovadă before/after și rollback. Cazul rămâne blocat static.')
})
