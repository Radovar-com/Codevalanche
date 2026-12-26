import { setInterval as laFiecare } from 'node:timers/promises'

/** Întreabă până primește o valoare adevărată; după `termen` întoarce ultimul răspuns. */
export async function panaCand(conditie, termen, pas = 50) {
  const limita = Date.now() + termen
  let raspuns = await conditie()
  if (raspuns) return raspuns
  for await (const _ of laFiecare(pas)) {
    raspuns = await conditie()
    if (raspuns || Date.now() >= limita) return raspuns
  }
}
