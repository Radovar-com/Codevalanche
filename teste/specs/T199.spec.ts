import { test } from '../fixtures/installed'

// No invented IPC barrier: the installed app has no owned pause/receipt at the
// pre-commit point. Killing after an acknowledged PUT is T188, not this case.
test.skip(true, 'În așteptare: lipsește fixture-ul nativ deținut pentru oprirea deterministă între scrierea temporară și commit, cu receipt și recuperare. Nu se simulează coruperea profilului; skip nu este PASS.')

test('T199 @P3 — Scrierea întreruptă înainte de commit recuperează o versiune completă', async () => {
  throw new Error('Fixture absent: sunt necesare barieră nativă de test, receipt al fazei de commit și oracol old-or-new exact. Cazul rămâne blocat static până la existența lor.')
})
