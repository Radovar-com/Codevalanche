import { test } from '../fixtures/installed'

test('T116 @P2 — Reluarea după resetarea limitei continuă conversația o singură dată', async () => {
  test.skip(true, 'Lipsește fixture-ul provider care poate atesta natural trecerea limit reached → reset disponibil și tura suspendată reală. Fără el nu se poate verifica Resume, aceeași conversație/run lineage, livrarea unică a mesajului și fișierul final; schimbarea ceasului sau a stării interne nu sunt acceptate.')
})
