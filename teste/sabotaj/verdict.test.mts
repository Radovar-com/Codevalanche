import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PRAG_PRIMUL_ECRAN_MS, verdictDupaActualizare, verdictInternetTaiat, verdictOprireBrusca, verdictPeVersiune, type DupaActualizare, type DupaInternetTaiat, type DupaOprireBrusca, type PeVersiune } from './verdict.ts'

const intreg: DupaOprireBrusca = { aPornit: true, setare: 'queue', setariPosibile: ['queue', 'steer'], raspunsVechiPeEcran: true, buleVechi: 1, lucruVechiIntreg: true, ciorna: 'nou', ciornePosibile: ['nou', 'vechi', ''], fisiereRupte: [], inRepaus: true }

test('oprire bruscă: totul la loc e „întreg”; fiecare stricăciune are numele ei', () => {
  assert.deepEqual(verdictOprireBrusca(intreg), { fel: 'intreg', ok: true })
  const cazuri: [Partial<DupaOprireBrusca>, string][] = [
    [{ aPornit: false }, 'nu-mai-porneste'],
    [{ fisiereRupte: ['live/settings.json'] }, 'fisiere-rupte'],
    [{ setare: null }, 'setari-necitite'],
    [{ setare: 'altceva' }, 'setare-stricata'],
    [{ raspunsVechiPeEcran: false }, 'conversatie-pierduta'],
    [{ buleVechi: 0 }, 'conversatie-pierduta'],
    [{ buleVechi: 2 }, 'mesaj-dublat'],
    [{ lucruVechiIntreg: false }, 'lucru-pierdut'],
    [{ ciorna: 'jumatate de cuv' }, 'ciorna-stricata'],
    [{ inRepaus: false }, 'ramas-in-lucru'],
  ]
  for (const [schimbare, fel] of cazuri) assert.deepEqual(verdictOprireBrusca({ ...intreg, ...schimbare }), { fel, ok: false }, fel)
})

test('oprire bruscă: o ciornă pierdută de tot e acceptată, una stricată nu', () => {
  assert.equal(verdictOprireBrusca({ ...intreg, ciorna: '' }).ok, true)
  assert.equal(verdictOprireBrusca({ ...intreg, ciorna: 'vechi' }).ok, true)
})

const online: DupaInternetTaiat = { legaturiInainte: 3, scrisLaTaiere: 400, scrisMinimDupa: 400, anunt: 'Connection lost. Retrying…', repausSingurDupaS: 40, stopAMers: null, reluat: true, buleDupaRepornire: [1, 1, 1], raspunsVechiDupaRepornire: true }

test('internet tăiat: întreg doar dacă omul a fost anunțat, nimic nu s-a pierdut și aplicația își revine', () => {
  assert.deepEqual(verdictInternetTaiat(online), { fel: 'intreg', ok: true, alProbei: false })
  const cazuri: [Partial<DupaInternetTaiat>, string][] = [
    [{ scrisMinimDupa: 100 }, 'raspuns-partial-pierdut'],
    [{ repausSingurDupaS: null, stopAMers: false }, 'atarna-si-stop-nu-merge'],
    [{ repausSingurDupaS: null, stopAMers: true, anunt: null }, 'atarna-in-tacere'],
    [{ reluat: false }, 'nu-isi-revine'],
    [{ buleDupaRepornire: [1, 0, 1] }, 'conversatie-pierduta'],
    [{ raspunsVechiDupaRepornire: false }, 'conversatie-pierduta'],
    [{ buleDupaRepornire: [1, 2, 1] }, 'mesaj-dublat'],
    [{ anunt: null }, 'oprit-fara-explicatie'],
  ]
  for (const [schimbare, fel] of cazuri) assert.equal(verdictInternetTaiat({ ...online, ...schimbare }).fel, fel, fel)
})

test('internet tăiat: o probă care nu a tăiat nimic nu acuză aplicația', () => {
  assert.deepEqual(verdictInternetTaiat({ ...online, legaturiInainte: 0 }), { fel: 'proxy-ocolit', ok: false, alProbei: true })
  assert.deepEqual(verdictInternetTaiat({ ...online, scrisLaTaiere: 0, scrisMinimDupa: 0 }), { fel: 'taiat-prea-devreme', ok: false, alProbei: true })
})

test('internet tăiat: așteaptă în lucru, dar anunțat și oprit cu Stop, e întreg', () => {
  assert.equal(verdictInternetTaiat({ ...online, repausSingurDupaS: null, stopAMers: true }).fel, 'intreg')
})

const versiune: PeVersiune = { aPornit: true, raspunsuri: [true, true], bule: [1, 1], setare: 'queue', setareAsteptata: 'queue', cerereNoua: true }

test('actualizare și întoarcere: fiecare pierdere are numele ei', () => {
  assert.deepEqual(verdictPeVersiune(versiune), { fel: 'intreg', ok: true })
  const cazuri: [Partial<PeVersiune>, string][] = [
    [{ aPornit: false }, 'nu-porneste'],
    [{ raspunsuri: [true, false] }, 'conversatie-pierduta'],
    [{ bule: [0, 1] }, 'conversatie-pierduta'],
    [{ bule: [1, 2] }, 'mesaj-dublat'],
    [{ setare: 'steer' }, 'setare-pierduta'],
    [{ setare: null }, 'setare-pierduta'],
    [{ cerereNoua: false }, 'nu-mai-lucreaza'],
  ]
  for (const [schimbare, fel] of cazuri) assert.equal(verdictPeVersiune({ ...versiune, ...schimbare }).fel, fel, fel)
})

const dupa: DupaActualizare = { aPornit: true, versiune: '1.1.78', versiuneAsteptata: '1.1.78', primulEcranMs: 4200, proiectVazut: true, raspunsVechiPeEcran: true, buleVechi: 1, setare: 'queue', setareAsteptata: 'queue', eroriPagina: [] }

test('prima pornire după actualizare: totul la loc sub 10 s e „întreg”; fiecare stricăciune are numele ei', () => {
  assert.deepEqual(verdictDupaActualizare(dupa), { fel: 'intreg', ok: true })
  assert.equal(verdictDupaActualizare({ ...dupa, primulEcranMs: PRAG_PRIMUL_ECRAN_MS }).ok, true)
  const cazuri: [Partial<DupaActualizare>, string][] = [
    [{ aPornit: false }, 'nu-porneste'],
    [{ versiune: '1.1.77' }, 'alta-versiune'],
    [{ primulEcranMs: null }, 'fara-timp'],
    [{ primulEcranMs: PRAG_PRIMUL_ECRAN_MS + 1 }, 'pornire-lenta'],
    [{ proiectVazut: false }, 'proiect-pierdut'],
    [{ raspunsVechiPeEcran: false }, 'conversatie-pierduta'],
    [{ buleVechi: 0 }, 'conversatie-pierduta'],
    [{ buleVechi: 2 }, 'mesaj-dublat'],
    [{ setare: 'steer' }, 'setare-pierduta'],
    [{ eroriPagina: ['TypeError: x'] }, 'erori-de-pagina'],
  ]
  for (const [schimbare, fel] of cazuri) assert.deepEqual(verdictDupaActualizare({ ...dupa, ...schimbare }), { fel, ok: false }, fel)
})

test('20 de porniri: curat doar 20 din 20 sub 15 s, fără document mut și fără erori de pagină', async () => {
  const { verdictPorniri, PRAG_PORNIRE_MS } = await import('./verdict.ts')
  const bun = { primulEcranMs: 4000, documentMut: false, eroriPagina: 0 }
  const douazeci = Array.from({ length: 20 }, () => ({ ...bun }))
  assert.equal(verdictPorniri(douazeci).fel, 'curat')
  assert.equal(verdictPorniri(douazeci.slice(0, 19)).fel, 'incomplet')
  const cu = (p: Partial<typeof bun>) => [...douazeci.slice(1), { ...bun, ...p }]
  assert.equal(verdictPorniri(cu({ primulEcranMs: PRAG_PORNIRE_MS })).fel, 'curat')
  assert.equal(verdictPorniri(cu({ primulEcranMs: PRAG_PORNIRE_MS + 1 })).fel, 'prea-lenta')
  assert.equal(verdictPorniri(cu({ primulEcranMs: null })).fel, 'nu-ajunge')
  assert.equal(verdictPorniri(cu({ documentMut: true })).fel, 'fereastra-neagra')
  assert.equal(verdictPorniri(cu({ eroriPagina: 1 })).fel, 'erori-pagina')
})

test('Stop taie curentul: curat doar dacă nu rămâne niciun program și nimic nu mai scrie', async () => {
  const { verdictStopTaie, verdictStopRunde } = await import('./verdict.ts')
  const curat = { aPornit: true, vazutInainte: 2, stopApasat: true, inRepaus: true, ramase: [], randuriDupa: 0 }
  assert.deepEqual(verdictStopTaie(curat), { fel: 'curat', ok: true, alProbei: false })
  assert.equal(verdictStopTaie({ ...curat, ramase: ['node.exe'] }).fel, 'program-ramas')
  assert.equal(verdictStopTaie({ ...curat, randuriDupa: 3 }).fel, 'inca-scrie')
  assert.equal(verdictStopTaie({ ...curat, inRepaus: false }).fel, 'stop-fara-efect')
  assert.deepEqual(verdictStopTaie({ ...curat, aPornit: false }), { fel: 'comanda-nepornita', ok: false, alProbei: true })
  // Stop apăsat și conversația tot „în lucru”: e al aplicației, chiar dacă programul cerut nu apucase să pornească.
  assert.deepEqual(verdictStopTaie({ ...curat, aPornit: false, inRepaus: false }), { fel: 'stop-fara-efect', ok: false, alProbei: false })
  assert.equal(verdictStopTaie({ ...curat, aPornit: false, stopApasat: false, inRepaus: false }).fel, 'comanda-nepornita')
  assert.deepEqual(verdictStopTaie({ ...curat, vazutInainte: 0 }), { fel: 'program-nevazut', ok: false, alProbei: true })
  const bune = Array.from({ length: 20 }, () => verdictStopTaie(curat))
  assert.deepEqual(verdictStopRunde(bune), { fel: 'dovedit', ok: true, curate: 20, valide: 20, aleProbei: 0 })
  // O singură rundă murdară strică dovada, oricâte curate ar fi.
  assert.equal(verdictStopRunde([...bune, verdictStopTaie({ ...curat, ramase: ['powershell.exe'] })]).fel, 'ramane-ceva-pornit')
  // Rundele în care proba n-a avut ce opri nu se numără: 19 curate + una a probei nu fac 20.
  assert.deepEqual(verdictStopRunde([...bune.slice(0, 19), verdictStopTaie({ ...curat, aPornit: false })]), { fel: 'prea-putine-runde', ok: false, curate: 19, valide: 19, aleProbei: 1 })
})

test('o zi întreagă: rezistă doar cu toate orele, toate cererile răspunse și fără creștere peste prag', async () => {
  const { verdictZiIntreaga, PRAG_CRESTERE_ZI } = await import('./verdict.ts')
  const ora = (n: number, privatMB = 1000, handleuri = 5000) => ({ ora: n, privatMB, handleuri, cerereRaspunsa: true, aplicatiaRaspunde: true, eroriPagina: 0 })
  const zi = Array.from({ length: 8 }, (_, i) => ora(i + 1, 1000 + i * 20, 5000 + i * 50))
  assert.deepEqual(verdictZiIntreaga(zi), { fel: 'rezista', ok: true, oreRulate: 8, cresteMemoriaDe: 1.14, crescHandleurileDe: 1.07, eroriPagina: 0 })
  assert.equal(verdictZiIntreaga(zi.slice(0, 5)).fel, 'oprita-inainte-de-capat')
  assert.equal(verdictZiIntreaga([...zi.slice(0, 7), { ...ora(8), aplicatiaRaspunde: false }]).fel, 'aplicatia-nu-raspunde')
  assert.equal(verdictZiIntreaga([...zi.slice(0, 7), { ...ora(8), cerereRaspunsa: false }]).fel, 'cerere-fara-raspuns')
  assert.equal(verdictZiIntreaga([...zi.slice(0, 7), ora(8, 1000 * PRAG_CRESTERE_ZI + 1)]).fel, 'memoria-creste')
  assert.equal(verdictZiIntreaga([...zi.slice(0, 7), ora(8, 1100, 5000 * PRAG_CRESTERE_ZI + 1)]).fel, 'handleurile-cresc')
})
