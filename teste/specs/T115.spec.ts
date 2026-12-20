import { test } from '../fixtures/installed'

test('T115 @P2 — Limita furnizorului arată resetarea confirmată de sursă', async () => {
  test.skip(true, 'Lipsește fixture-ul dedicat de provider cu usage limit real, identitate de conexiune și timestamp de reset verificabile. Baseline oferă numai CLI autentificat; nu consumăm cota și nu injectăm un banner pentru a fabrica rezultatul. La furnizarea fixture-ului se vor compara severity, resetarea și linkul cardului codevalanche-usage-limit-banner cu observația providerului.')
})
