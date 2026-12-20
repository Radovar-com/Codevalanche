// Verdictele probelor care strică intenționat. Funcții pure, fără importuri: se probează singure (verdict.test.mts).
// Întrebarea e mereu aceeași: după ce am stricat ceva cu bună știință, omul și-a pierdut sau și-a stricat datele?

// ---- 1. Oprire bruscă în timpul unei salvări -------------------------------------------------------------------
export type DupaOprireBrusca = {
  /** Aplicația a pornit din nou și a ajuns la ecranul de lucru. */
  aPornit: boolean
  /** Setarea schimbată în clipa opririi: citită după repornire; `null` dacă setările nu se mai pot citi. */
  setare: string | null
  setariPosibile: readonly string[]
  /** Răspunsul și mesajul dinaintea opririi, pe ecran după repornire. */
  raspunsVechiPeEcran: boolean
  buleVechi: number
  /** Fișierul făcut de cererea dinaintea opririi. */
  lucruVechiIntreg: boolean
  /** Ce era în căsuță: după repornire e textul nou, cel vechi sau nimic; orice altceva e stricat. */
  ciorna: string
  ciornePosibile: readonly string[]
  /** Fișiere de stare din profil care nu se mai pot citi (JSON rupt). */
  fisiereRupte: readonly string[]
  /** Conversația a ajuns în repaus după repornire (nu rămâne „în lucru” la nesfârșit). */
  inRepaus: boolean
}
export function verdictOprireBrusca(o: DupaOprireBrusca) {
  const fel = !o.aPornit ? 'nu-mai-porneste'
    : o.fisiereRupte.length > 0 ? 'fisiere-rupte'
    : o.setare === null ? 'setari-necitite'
    : !o.setariPosibile.includes(o.setare) ? 'setare-stricata'
    : !o.raspunsVechiPeEcran || o.buleVechi === 0 ? 'conversatie-pierduta'
    : o.buleVechi > 1 ? 'mesaj-dublat'
    : !o.lucruVechiIntreg ? 'lucru-pierdut'
    : !o.ciornePosibile.includes(o.ciorna) ? 'ciorna-stricata'
    : !o.inRepaus ? 'ramas-in-lucru'
    : 'intreg'
  return { fel, ok: fel === 'intreg' }
}

// ---- 2. Internet tăiat în timpul unui răspuns -----------------------------------------------------------------
export type DupaInternetTaiat = {
  /** Câte legături ale agentului au trecut prin proxy-ul probei înainte de tăiere; 0 = proba nu a tăiat nimic. */
  legaturiInainte: number
  /** Caractere de răspuns pe ecran în clipa tăierii și cel mai puțin văzut după aceea. */
  scrisLaTaiere: number
  scrisMinimDupa: number
  /** Ecranul a spus ceva omului (un rând de eroare sau de reîncercare), cu textul lui. */
  anunt: string | null
  /** A ajuns singură în repaus, în câte secunde; `null` dacă încă „lucra” la capătul așteptării. */
  repausSingurDupaS: number | null
  /** Dacă n-a ajuns singură: Stop a adus-o în repaus. */
  stopAMers: boolean | null
  /** Cu internetul înapoi, o cerere nouă a primit răspuns. */
  reluat: boolean
  /** După închidere și redeschidere: fiecare mesaj al omului o dată, răspunsul dinaintea tăierii la loc. */
  buleDupaRepornire: readonly number[]
  raspunsVechiDupaRepornire: boolean
}
export function verdictInternetTaiat(o: DupaInternetTaiat) {
  const fel = o.legaturiInainte === 0 ? 'proxy-ocolit'
    : o.scrisLaTaiere === 0 ? 'taiat-prea-devreme'
    : o.scrisMinimDupa < o.scrisLaTaiere * 0.9 ? 'raspuns-partial-pierdut'
    : o.repausSingurDupaS === null && o.stopAMers === false ? 'atarna-si-stop-nu-merge'
    : o.repausSingurDupaS === null && o.anunt === null ? 'atarna-in-tacere'
    : !o.reluat ? 'nu-isi-revine'
    : o.buleDupaRepornire.some(n => n === 0) || !o.raspunsVechiDupaRepornire ? 'conversatie-pierduta'
    : o.buleDupaRepornire.some(n => n > 1) ? 'mesaj-dublat'
    : o.anunt === null ? 'oprit-fara-explicatie'
    : 'intreg'
  // „proxy-ocolit” și „taiat-prea-devreme” sunt ale probei, nu ale aplicației: proba nu a stricat ce voia să strice.
  return { fel, ok: fel === 'intreg', alProbei: fel === 'proxy-ocolit' || fel === 'taiat-prea-devreme' }
}

// ---- 3. Actualizare, apoi întoarcere la versiunea veche -------------------------------------------------------
export type PeVersiune = {
  aPornit: boolean
  /** Pentru fiecare cerere făcută până acum: răspunsul e pe ecran, mesajul apare de câte ori. */
  raspunsuri: readonly boolean[]
  bule: readonly number[]
  setare: string | null
  setareAsteptata: string
  /** O cerere nouă pe această versiune a primit răspuns și a lăsat fișierul cerut. */
  cerereNoua: boolean
}
export function verdictPeVersiune(o: PeVersiune) {
  const fel = !o.aPornit ? 'nu-porneste'
    : o.raspunsuri.some(ok => !ok) || o.bule.some(n => n === 0) ? 'conversatie-pierduta'
    : o.bule.some(n => n > 1) ? 'mesaj-dublat'
    : o.setare !== o.setareAsteptata ? 'setare-pierduta'
    : !o.cerereNoua ? 'nu-mai-lucreaza'
    : 'intreg'
  return { fel, ok: fel === 'intreg' }
}

// ---- 4. Prima pornire după actualizare (MANDAT-BUILDER-ACTUALIZARE, proba 2, 28 nov 2026) ---------------------
export const PRAG_PRIMUL_ECRAN_MS = 10_000
export type DupaActualizare = {
  aPornit: boolean
  versiune: string
  versiuneAsteptata: string
  /** De la pornirea procesului până la ecranul de lucru, după pulsul aplicației; null dacă nu l-a raportat. */
  primulEcranMs: number | null
  proiectVazut: boolean
  raspunsVechiPeEcran: boolean
  buleVechi: number
  setare: string | null
  setareAsteptata: string
  eroriPagina: readonly string[]
}
export function verdictDupaActualizare(o: DupaActualizare) {
  const fel = !o.aPornit ? 'nu-porneste'
    : o.versiune !== o.versiuneAsteptata ? 'alta-versiune'
    : o.primulEcranMs === null ? 'fara-timp'
    : o.primulEcranMs > PRAG_PRIMUL_ECRAN_MS ? 'pornire-lenta'
    : !o.proiectVazut ? 'proiect-pierdut'
    : !o.raspunsVechiPeEcran || o.buleVechi === 0 ? 'conversatie-pierduta'
    : o.buleVechi > 1 ? 'mesaj-dublat'
    : o.setare !== o.setareAsteptata ? 'setare-pierduta'
    : o.eroriPagina.length ? 'erori-de-pagina'
    : 'intreg'
  return { fel, ok: fel === 'intreg' }
}

// Linia de sosire, criteriul 2 (Maintainer, 27 nov 23:09): 20 de porniri la rând; una peste 15 s sau una care nu ajunge la
// ecranul de lucru oprește versiunea. „Fereastră neagră” = documentul Studio încărcat care nu rulează: jurnalul scrie
// `studio document silent`; o eroare de pagină (`studio page error`) se numără și ea.
export const PRAG_PORNIRE_MS = 15_000
export type Pornire = { primulEcranMs: number | null; documentMut: boolean; eroriPagina: number }
export function verdictPorniri(porniri: Pornire[], asteptate = 20) {
  const lente = porniri.filter(p => p.primulEcranMs !== null && p.primulEcranMs > PRAG_PORNIRE_MS).length
  const neajunse = porniri.filter(p => p.primulEcranMs === null).length
  const negre = porniri.filter(p => p.documentMut).length
  const cuErori = porniri.filter(p => p.eroriPagina > 0).length
  const fel = porniri.length < asteptate ? 'incomplet' : neajunse ? 'nu-ajunge' : negre ? 'fereastra-neagra' : lente ? 'prea-lenta' : cuErori ? 'erori-pagina' : 'curat'
  return { fel, ok: fel === 'curat', lente, neajunse, negre, cuErori }
}

// ---- 6. Stop taie tot curentul (P13) ---------------------------------------------------------------------------
export type DupaStop = {
  /** Programul cerut agentului chiar a pornit (fișierul lui creștea) și proba îl vedea printre procese. */
  aPornit: boolean
  vazutInainte: number
  /** Proba a apăsat Stop (butonul era pe ecran). */
  stopApasat: boolean
  /** După Stop conversația a ajuns în repaus. */
  inRepaus: boolean
  /** Programele rundei încă pornite la 10 s după Stop: numele lor. */
  ramase: readonly string[]
  /** Rânduri scrise în fișierele rundei în cele 10 s de după Stop. */
  randuriDupa: number
}
export function verdictStopTaie(o: DupaStop) {
  // Un Stop apăsat care nu aduce conversația în repaus e stricăciune oricum, chiar dacă programul cerut nu pornise
  // (1.1.77.2: Stop apăsat cât agentul se gândea a rămas la „Canceling” peste trei minute).
  const fel = o.stopApasat && !o.inRepaus ? 'stop-fara-efect'
    : !o.aPornit ? 'comanda-nepornita'
    : o.vazutInainte === 0 ? 'program-nevazut'
    : o.ramase.length > 0 ? 'program-ramas'
    : o.randuriDupa > 0 ? 'inca-scrie'
    : 'curat'
  // Primele două sunt ale probei: n-a avut ce opri sau n-a putut vedea programul. Nu se numără nici bine, nici rău.
  return { fel, ok: fel === 'curat', alProbei: fel === 'comanda-nepornita' || fel === 'program-nevazut' }
}
/** P13 e dovedit doar cu numărul cerut de runde curate și niciuna murdară. */
export function verdictStopRunde(runde: readonly ReturnType<typeof verdictStopTaie>[], cerute = 20) {
  const valide = runde.filter(runda => !runda.alProbei)
  const curate = valide.filter(runda => runda.ok).length
  const fel = valide.some(runda => !runda.ok) ? 'ramane-ceva-pornit' : curate < cerute ? 'prea-putine-runde' : 'dovedit'
  return { fel, ok: fel === 'dovedit', curate, valide: valide.length, aleProbei: runde.length - valide.length }
}

// ---- 7. O zi întreagă (P21) -----------------------------------------------------------------------------------
/** De câte ori au voie să crească memoria și handle-urile de la prima oră la ultima. */
export const PRAG_CRESTERE_ZI = 2
export type OraDeLucru = { ora: number; privatMB: number; handleuri: number; cerereRaspunsa: boolean; aplicatiaRaspunde: boolean; eroriPagina: number }
export function verdictZiIntreaga(ore: readonly OraDeLucru[], cerute = 8) {
  const prima = ore[0], ultima = ore.at(-1)
  // Pragul se judecă pe raportul întreg; rotunjirea e doar pentru afișat (2,001 rotunjit la 2 ar fi trecut).
  const crestere = (camp: 'privatMB' | 'handleuri') => prima && ultima && prima[camp] > 0 ? ultima[camp] / prima[camp] : null
  const memorie = crestere('privatMB'), handleuri = crestere('handleuri')
  const afisat = (raport: number | null) => raport === null ? null : Math.round(raport * 100) / 100
  const fel = ore.length < cerute ? 'oprita-inainte-de-capat'
    : ore.some(ora => !ora.aplicatiaRaspunde) ? 'aplicatia-nu-raspunde'
    : ore.some(ora => !ora.cerereRaspunsa) ? 'cerere-fara-raspuns'
    : memorie !== null && memorie > PRAG_CRESTERE_ZI ? 'memoria-creste'
    : handleuri !== null && handleuri > PRAG_CRESTERE_ZI ? 'handleurile-cresc'
    : 'rezista'
  return { fel, ok: fel === 'rezista', oreRulate: ore.length, cresteMemoriaDe: afisat(memorie), crescHandleurileDe: afisat(handleuri), eroriPagina: ore.reduce((sum, ora) => sum + ora.eroriPagina, 0) }
}
