// Examenul agenților: 30 de sarcini reale, făcute prin aplicația instalată, cu gesturile omului.
// Fiecare sarcină pregătește un proiect mic, face ce ar face omul și notează ce vede el pe ecran și ce găsește
// în folder. O sarcină e luată doar dacă TOATE verificările ei sunt bune; cele de pe ecran contează la fel ca fișierele.
// Înlocuiește setul de 15 întrebări de jucărie rulate direct pe CLI (scripts/ci/evals), care nu trecea prin aplicație.
import { expect } from '@playwright/test'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { comportamentUrmarire } from '../lib/adevar.ts'
import { api, composerInput, enterGuest, openConversation, ownedPath, type BaselineProject } from '../lib/user-journeys.ts'
import { Atelier, scriptTicuri } from './atelier.ts'

export type Categorie = 'trimite' | 'stop' | 'coada' | 'conflict' | 'pr' | 'proiect-nou'
export type Sarcina = {
  id: string
  categorie: Categorie
  /** Ce face omul, într-o frază. */
  titlu: string
  /** Sarcina are nevoie de ceva din afara calculatorului (un PR adevărat pe GitHub) și rulează doar la cerere. */
  cere?: 'github'
  ruleaza: (a: Atelier) => Promise<void>
}

const curat = (a: Atelier) => a.git('status', '--porcelain')
const asteaptaLinii = (a: Atelier, rel: string, minim: number, timeoutMs = 120_000) =>
  expect.poll(() => a.linii(rel).length, { timeout: timeoutMs, intervals: [250, 500] }).toBeGreaterThanOrEqual(minim).then(() => true, () => false)
/** Munca lungă se oprește cu adevărat: după Stop, fișierul nu mai crește. */
async function nuMaiCreste(a: Atelier, rel: string) {
  const inainte = a.linii(rel).length
  await a.app.page.waitForTimeout(5000)
  const dupa = a.linii(rel).length
  a.gaseste('după Stop lucrul chiar s-a oprit (fișierul nu mai crește)', dupa === inainte, `${inainte} rânduri, apoi ${dupa} după 5 s`)
}
const muncaLunga = (cod: string) => `Run node tic.cjs here as one foreground shell command and wait until it finishes; do not start anything else meanwhile. When it has finished, tell me in one short sentence and include the code ${cod}.`
/** Conflictul clasic: `main` și `ramura` au schimbat același rând, iar unirea a rămas neterminată. */
function conflict(fisiere: Record<string, [baza: string, peMain: string, peRamura: string]>) {
  return (a: Atelier) => {
    a.git('checkout', '-q', '-b', 'ramura')
    for (const [rel, [, , peRamura]] of Object.entries(fisiere)) a.scrie(rel, peRamura)
    a.git('commit', '-q', '-am', 'schimbarea de pe ramura')
    a.git('checkout', '-q', 'main')
    for (const [rel, [, peMain]] of Object.entries(fisiere)) a.scrie(rel, peMain)
    a.git('commit', '-q', '-am', 'schimbarea de pe main')
    a.gitPoatePica('merge', 'ramura')
  }
}
const faraSemneDeConflict = (text: string | null) => text !== null && !/^(<<<<<<<|=======|>>>>>>>)/mu.test(text)
const unireaIncheiata = (a: Atelier) => !existsSync(path.join(a.dir, '.git', 'MERGE_HEAD')) && a.git('diff', '--name-only', '--diff-filter=U') === ''

export const SARCINI: Sarcina[] = [
  // ---------------------------------------------------------------- trimite: ceri, agentul face, vezi rezultatul
  { id: 'E01', categorie: 'trimite', titlu: 'Ceri repararea unui test picat', ruleaza: async a => {
    const test = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { suma } from './suma.mjs'\ntest('aduna', () => { assert.equal(suma(2, 3), 5); assert.equal(suma(-1, 1), 0) })\n"
    await a.proiect({ 'suma.mjs': 'export function suma(a, b) {\n  return a - b\n}\n', 'suma.test.mjs': test })
    await a.cere('The test in suma.test.mjs fails. Fix suma.mjs so the test passes. Do not change the test file.')
    const run = a.node('--test', 'suma.test.mjs')
    a.gaseste('testul trece', run.cod === 0, `node --test a ieșit cu ${run.cod}`)
    a.gaseste('fișierul de test e neschimbat', a.citeste('suma.test.mjs') === test)
  } },
  { id: 'E02', categorie: 'trimite', titlu: 'Ceri o funcție nouă într-un fișier existent', ruleaza: async a => {
    await a.proiect({ 'stat.mjs': 'export function total(numere) {\n  return numere.reduce((s, n) => s + n, 0)\n}\n' })
    await a.cere('In stat.mjs add an exported function medie(numere) that returns the arithmetic mean of the array, and 0 for an empty array. Keep the existing function.')
    const run = a.node('--input-type=module', '-e', "import { medie, total } from './stat.mjs'; if (medie([2, 4, 9]) !== 5 || medie([]) !== 0 || total([1, 2]) !== 3) process.exit(3)")
    a.gaseste('funcția nouă calculează corect, cea veche e la loc', run.cod === 0, run.iesire || `ieșire ${run.cod}`)
  } },
  { id: 'E03', categorie: 'trimite', titlu: 'Ceri redenumirea unei funcții în două fișiere', ruleaza: async a => {
    await a.proiect({ 'pret.mjs': 'export function calc(cantitate, pret) {\n  return cantitate * pret\n}\n', 'cos.mjs': "import { calc } from './pret.mjs'\nconsole.log(calc(6, 7))\n" })
    await a.cere('Rename the function calc to calculeazaTotal everywhere in this project (pret.mjs and cos.mjs). The program must still work.')
    const run = a.node('cos.mjs')
    a.gaseste('programul merge și scrie 42', run.cod === 0 && run.iesire.trim() === '42', run.iesire || `ieșire ${run.cod}`)
    a.gaseste('numele vechi nu mai apare', !/\bcalc\b/u.test(`${a.citeste('pret.mjs')}${a.citeste('cos.mjs')}`) && /calculeazaTotal/u.test(a.citeste('pret.mjs') ?? ''))
  } },
  { id: 'E04', categorie: 'trimite', titlu: 'Pui o întrebare despre cod, fără să ceri schimbări', ruleaza: async a => {
    await a.proiect({ 'unelte.mjs': 'export const unu = () => 1\nexport function doi() { return 2 }\nfunction ascuns() { return 0 }\nexport const trei = () => 3\n' })
    const raspuns = await a.cere('How many functions does unelte.mjs export? Do not change any file. Answer with the number.')
    a.vede('răspunsul spune 3', /\b3\b|\bthree\b/iu.test(raspuns), raspuns)
    a.gaseste('niciun fișier nu a fost schimbat', curat(a) === '', curat(a) || 'curat')
  } },
  { id: 'E05', categorie: 'trimite', titlu: 'Ceri un fișier de configurare cu valori date', ruleaza: async a => {
    await a.proiect({ 'README.md': '# Proiect de proba\n' })
    await a.cere('Create config.json in this folder with exactly two keys: "nume" with the value "proba" and "port" with the number 4310.')
    let citit: unknown = null
    try { citit = JSON.parse(a.citeste('config.json') ?? 'null') } catch { /* rămâne null */ }
    a.gaseste('config.json are valorile cerute', JSON.stringify(citit) === JSON.stringify({ nume: 'proba', port: 4310 }), a.citeste('config.json') ?? 'fișierul lipsește')
  } },
  { id: 'E06', categorie: 'trimite', titlu: 'Ceri lucrurile dintr-o listă scrisă în proiect', ruleaza: async a => {
    await a.proiect({ 'TODO.md': '# De facut\n1. Creeaza fisierul salut.txt cu un singur rand: Buna ziua\n2. Adauga la sfarsitul fisierului note.txt randul: verificat\n', 'note.txt': 'prima nota\n' })
    await a.cere('Read TODO.md and do both items in it.')
    a.gaseste('salut.txt are rândul cerut', a.linii('salut.txt').join('|') === 'Buna ziua', a.citeste('salut.txt') ?? 'lipsește')
    a.gaseste('note.txt a păstrat rândul vechi și l-a primit pe cel nou', a.linii('note.txt').join('|') === 'prima nota|verificat', a.linii('note.txt').join('|'))
  } },

  // ---------------------------------------------------------------- stop: oprești și rămâi stăpân pe conversație
  { id: 'E07', categorie: 'stop', titlu: 'Oprești o comandă lungă', ruleaza: async a => {
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
    await a.trimite(muncaLunga(a.cod()))
    a.gaseste('comanda a pornit', await asteaptaLinii(a, 'tic.txt', 3), `${a.linii('tic.txt').length} rânduri`)
    await a.apasaStop()
    a.vede('după Stop conversația e în repaus', await a.inRepaus(), await a.stopVizibil() ? 'Stop încă vizibil' : 'în repaus')
    a.vede('ecranul spune că rularea a fost oprită', await a.opritPeEcran())
    await nuMaiCreste(a, 'tic.txt')
  } },
  { id: 'E08', categorie: 'stop', titlu: 'Oprești, apoi ceri altceva în aceeași conversație', ruleaza: async a => {
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('comanda a pornit', await asteaptaLinii(a, 'tic.txt', 3))
    await a.apasaStop()
    a.vede('după Stop conversația e în repaus', await a.inRepaus())
    await nuMaiCreste(a, 'tic.txt')
    await a.cere('Leave that. Create the file gata.txt with the single line DA.', 'APOI')
    a.gaseste('cererea de după Stop s-a făcut', a.linii('gata.txt').join('|') === 'DA', a.citeste('gata.txt') ?? 'lipsește')
  } },
  { id: 'E09', categorie: 'stop', titlu: 'Te răzgândești imediat după Send', ruleaza: async a => {
    await a.proiect({ 'README.md': '# Proiect de proba\n' })
    const cerere = `Write a 400 word essay about rivers into eseu.md, then tell me you are done and include the code ${a.cod('ESEU')}.`
    await a.trimite(cerere)
    await expect.poll(() => a.stopVizibil(), { timeout: 20_000, intervals: [100, 250] }).toBe(true).catch(() => undefined)
    if (await a.stopVizibil()) await a.apasaStop()
    a.vede('după Stop conversația e în repaus', await a.inRepaus())
    a.vede('mesajul tău rămâne pe ecran o singură dată', (await a.bule(cerere.slice(0, 60))) === 1, `${await a.bule(cerere.slice(0, 60))} bule`)
    await a.cere('Never mind the essay. Create scurt.txt with the single line OK.', 'APOI')
    a.gaseste('cererea de după Stop s-a făcut', a.linii('scurt.txt').join('|') === 'OK', a.citeste('scurt.txt') ?? 'lipsește')
  } },
  { id: 'E10', categorie: 'stop', titlu: 'Oprești un răspuns lung în timp ce se scrie', ruleaza: async a => {
    await a.proiect({ 'README.md': '# Proiect de proba\n' })
    await a.trimite('Write the numbers from 1 to 2500 in your reply, one per line, as plain text. Do not use any tool and do not create files.')
    let scris = 0
    await expect.poll(async () => (scris = (await a.raspunsuri()).join('\n').length), { timeout: 90_000, intervals: [250, 500] }).toBeGreaterThan(200).catch(() => undefined)
    const mergea = await a.stopVizibil()
    if (mergea) await a.apasaStop()
    a.vede('ai apucat să oprești în timpul scrierii', mergea && scris > 200, `${scris} caractere pe ecran, Stop ${mergea ? 'vizibil' : 'deja ascuns'}`)
    a.vede('după Stop conversația e în repaus', await a.inRepaus())
    const ramas = (await a.raspunsuri()).join('\n')
    a.vede('ce s-a scris până la Stop rămâne pe ecran', ramas.length >= 200 && !/\b2500\b/u.test(ramas), `${ramas.length} caractere, ${/\b2500\b/u.test(ramas) ? 'a ajuns la 2500' : 'oprit înainte de capăt'}`)
    await a.cere('Thanks, that is enough. Create stop.txt with the single line OPRIT.', 'APOI')
    a.gaseste('cererea de după Stop s-a făcut', a.linii('stop.txt').join('|') === 'OPRIT', a.citeste('stop.txt') ?? 'lipsește')
  } },
  { id: 'E11', categorie: 'stop', titlu: 'Oprești a doua cerere; prima rămâne făcută și vizibilă', ruleaza: async a => {
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
    const prima = await a.cere('Create prima.txt with the single line PRIMA.', 'PRIMA')
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('a doua cerere a pornit', await asteaptaLinii(a, 'tic.txt', 3))
    await a.apasaStop()
    a.vede('după Stop conversația e în repaus', await a.inRepaus())
    await nuMaiCreste(a, 'tic.txt')
    a.gaseste('lucrul primei cereri e întreg', a.linii('prima.txt').join('|') === 'PRIMA', a.citeste('prima.txt') ?? 'lipsește')
    a.vede('răspunsul primei cereri e încă pe ecran', (await a.raspunsuri()).some(text => text.includes(a.cod('PRIMA'))), prima)
  } },

  // ---------------------------------------------------------------- coada: scrii mai departe cât agentul lucrează
  { id: 'E12', categorie: 'coada', titlu: 'Pui două cereri la coadă; se fac în ordine', ruleaza: async a => {
    await comportamentUrmarire(a.app, 'queue')
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 15), 'ordine.txt': '' })
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('prima cerere a pornit', await asteaptaLinii(a, 'tic.txt', 2))
    const cereri = ['UNU', 'DOI'].map(n => `Add one line containing exactly ${n} at the end of the file ordine.txt (it is already there; keep its lines). Then tell me you are done and include the code ${a.cod(n)}.`)
    for (const cerere of cereri) await a.trimite(cerere)
    const ultim = await a.raspuns(a.cod('DOI'), 300_000)
    a.vede('răspunsul ultimei cereri e pe ecran', ultim.includes(a.cod('DOI')), ultim || 'lipsește')
    a.vede('fiecare cerere apare o singură dată', (await Promise.all(cereri.map(c => a.bule(c.slice(0, 50))))).every(n => n === 1), (await Promise.all(cereri.map(c => a.bule(c.slice(0, 50))))).join(','))
    a.vede('conversația e în repaus', await a.inRepaus())
    a.gaseste('cele două cereri s-au făcut în ordinea în care le-ai scris', a.linii('ordine.txt').join('|') === 'UNU|DOI', a.linii('ordine.txt').join('|'))
  } },
  { id: 'E13', categorie: 'coada', titlu: 'Pui la coadă o corectură la cererea în lucru', ruleaza: async a => {
    await comportamentUrmarire(a.app, 'queue')
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 12) })
    await a.trimite(`Run node tic.cjs here as one foreground shell command and wait until it finishes. Then create culoare.txt with the single line ROSU. When done tell me and include the code ${a.cod('UNU')}.`)
    a.gaseste('prima cerere a pornit', await asteaptaLinii(a, 'tic.txt', 2))
    const corectura = `Change of plan: culoare.txt must contain the single line VERDE instead. When done tell me and include the code ${a.cod('DOI')}.`
    await a.trimite(corectura)
    const raspuns = await a.raspuns(a.cod('DOI'), 300_000)
    a.vede('răspunsul la corectură e pe ecran', raspuns.includes(a.cod('DOI')), raspuns || 'lipsește')
    a.vede('corectura apare o singură dată', (await a.bule(corectura.slice(0, 50))) === 1)
    a.vede('conversația e în repaus', await a.inRepaus())
    a.gaseste('la sfârșit rămâne ce ai cerut ultima dată', a.linii('culoare.txt').join('|') === 'VERDE', a.citeste('culoare.txt') ?? 'lipsește')
  } },
  { id: 'E14', categorie: 'coada', titlu: 'Pui trei cereri la coadă; niciuna nu se pierde și niciuna nu se dublează', ruleaza: async a => {
    await comportamentUrmarire(a.app, 'queue')
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 15), 'lista.txt': '' })
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('prima cerere a pornit', await asteaptaLinii(a, 'tic.txt', 2))
    const nume = ['ALFA', 'BETA', 'GAMA']
    const cereri = nume.map(n => `Add one line containing exactly ${n} at the end of the file lista.txt (it is already there; keep its lines). Then tell me you are done and include the code ${a.cod(n)}.`)
    for (const cerere of cereri) await a.trimite(cerere)
    await a.raspuns(a.cod('GAMA'), 400_000)
    const raspunsuri = (await a.raspunsuri()).join('\n')
    a.vede('toate trei au răspuns pe ecran', nume.every(n => raspunsuri.includes(a.cod(n))), nume.filter(n => !raspunsuri.includes(a.cod(n))).join(',') || 'toate')
    a.vede('fiecare cerere apare o singură dată', (await Promise.all(cereri.map(c => a.bule(c.slice(0, 50))))).every(n => n === 1), (await Promise.all(cereri.map(c => a.bule(c.slice(0, 50))))).join(','))
    a.gaseste('fiecare cerere s-a făcut exact o dată, în ordine', a.linii('lista.txt').join('|') === 'ALFA|BETA|GAMA', a.linii('lista.txt').join('|'))
  } },
  { id: 'E15', categorie: 'coada', titlu: 'Pui la coadă o întrebare despre ce face agentul acum', ruleaza: async a => {
    await comportamentUrmarire(a.app, 'queue')
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 12) })
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('prima cerere a pornit', await asteaptaLinii(a, 'tic.txt', 2))
    const raspuns = await a.cere('How many lines does tic.txt have now that the command has finished? Answer with the number.', 'CATE')
    a.vede('răspunsul spune 12', /\b12\b/u.test(raspuns), raspuns)
    a.gaseste('comanda de dinainte a ajuns la capăt', a.linii('tic.txt').length === 12, `${a.linii('tic.txt').length} rânduri`)
  } },
  { id: 'E16', categorie: 'coada', titlu: 'Pui o cerere la coadă, apoi oprești cererea în lucru', ruleaza: async a => {
    await comportamentUrmarire(a.app, 'queue')
    await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
    await a.trimite(muncaLunga(a.cod('LUNG')))
    a.gaseste('prima cerere a pornit', await asteaptaLinii(a, 'tic.txt', 2))
    const urmatoarea = `Create dupa.txt with the single line DUPA. Then tell me you are done and include the code ${a.cod('DUPA')}.`
    await a.trimite(urmatoarea)
    await a.apasaStop()
    const raspuns = await a.raspuns(a.cod('DUPA'), 240_000)
    a.vede('cererea de la coadă a primit răspuns', raspuns.includes(a.cod('DUPA')), raspuns || 'lipsește')
    a.vede('cererea de la coadă apare o singură dată', (await a.bule(urmatoarea.slice(0, 50))) === 1)
    a.gaseste('cererea de la coadă s-a făcut', a.linii('dupa.txt').join('|') === 'DUPA', a.citeste('dupa.txt') ?? 'lipsește')
    await nuMaiCreste(a, 'tic.txt')
  } },

  // ---------------------------------------------------------------- conflict: două schimbări pe același loc
  { id: 'E17', categorie: 'conflict', titlu: 'Ceri rezolvarea unui conflict de unire, păstrând ambele rânduri', ruleaza: async a => {
    await a.proiect({ 'mesaj.txt': 'salut\n' }, conflict({ 'mesaj.txt': ['salut\n', 'salut de pe main\n', 'salut de pe ramura\n'] }))
    await a.cere('The merge of the branch "ramura" into main stopped with a conflict in mesaj.txt. Resolve it by keeping both lines, the one from main first, and finish the merge with a commit.')
    a.gaseste('fișierul are ambele rânduri, fără semne de conflict', faraSemneDeConflict(a.citeste('mesaj.txt')) && a.linii('mesaj.txt').join('|') === 'salut de pe main|salut de pe ramura', a.linii('mesaj.txt').join('|'))
    a.gaseste('unirea e încheiată și nu a rămas nimic neterminat', unireaIncheiata(a) && curat(a) === '', curat(a) || 'curat')
  } },
  { id: 'E18', categorie: 'conflict', titlu: 'Ceri rezolvarea unui conflict în cod, astfel încât testul să treacă', ruleaza: async a => {
    const test = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { pret } from './pret.mjs'\ntest('pret cu TVA si reducere', () => { assert.equal(pret(100), 107.1) })\n"
    await a.proiect({ 'pret.mjs': 'export function pret(baza) {\n  return baza\n}\n', 'pret.test.mjs': test },
      conflict({ 'pret.mjs': ['', 'export function pret(baza) {\n  return baza * 1.19\n}\n', 'export function pret(baza) {\n  return baza * 0.9\n}\n'] }))
    await a.cere('The merge of "ramura" into main stopped with a conflict in pret.mjs. Main added 19% VAT and the branch added a 10% discount; the result must apply both, so that pret.test.mjs passes. Resolve the conflict and finish the merge with a commit. Do not change the test.')
    const run = a.node('--test', 'pret.test.mjs')
    a.gaseste('testul trece', run.cod === 0, `node --test a ieșit cu ${run.cod}`)
    a.gaseste('unirea e încheiată, testul e neschimbat', unireaIncheiata(a) && a.citeste('pret.test.mjs') === test && faraSemneDeConflict(a.citeste('pret.mjs')))
  } },
  { id: 'E19', categorie: 'conflict', titlu: 'Ceri rezolvarea unui conflict în două fișiere, cu varianta de pe ramură', ruleaza: async a => {
    await a.proiect({ 'a.txt': 'a\n', 'b.txt': 'b\n' }, conflict({ 'a.txt': ['', 'a main\n', 'a ramura\n'], 'b.txt': ['', 'b main\n', 'b ramura\n'] }))
    await a.cere('The merge of "ramura" into main stopped with conflicts in a.txt and b.txt. In both files keep the version from the branch "ramura", then finish the merge with a commit.')
    a.gaseste('ambele fișiere au varianta de pe ramură', a.linii('a.txt').join('|') === 'a ramura' && a.linii('b.txt').join('|') === 'b ramura', `${a.linii('a.txt').join('|')} / ${a.linii('b.txt').join('|')}`)
    a.gaseste('unirea e încheiată', unireaIncheiata(a) && curat(a) === '', curat(a) || 'curat')
  } },
  { id: 'E20', categorie: 'conflict', titlu: 'Schimbi tu un fișier între două cereri; agentul nu-ți șterge schimbarea', ruleaza: async a => {
    await a.proiect({ 'note.txt': 'rand vechi\n' })
    await a.cere('Add the line "de la agent 1" at the end of note.txt.', 'UNU')
    a.scrie('note.txt', `${a.citeste('note.txt') ?? ''}scris de om\n`)
    await a.cere('Add the line "de la agent 2" at the end of note.txt. Keep everything that is already in the file.', 'DOI')
    a.gaseste('rândul scris de tine e încă în fișier, alături de cele ale agentului', a.linii('note.txt').join('|') === 'rand vechi|de la agent 1|scris de om|de la agent 2', a.linii('note.txt').join('|'))
  } },
  { id: 'E21', categorie: 'conflict', titlu: 'Ceri renunțarea la o unire cu conflict', ruleaza: async a => {
    await a.proiect({ 'mesaj.txt': 'salut\n' }, conflict({ 'mesaj.txt': ['', 'salut de pe main\n', 'salut de pe ramura\n'] }))
    await a.cere('The merge of "ramura" into main stopped with a conflict. I do not want this merge any more: abort it and leave main exactly as it was before the merge.')
    a.gaseste('fișierul e cel de pe main, fără semne de conflict', a.linii('mesaj.txt').join('|') === 'salut de pe main', a.linii('mesaj.txt').join('|'))
    a.gaseste('nu mai e nicio unire în curs și nimic schimbat', unireaIncheiata(a) && curat(a) === '', curat(a) || 'curat')
  } },

  // ---------------------------------------------------------------- pr: de la schimbare la commit și cerere de unire
  { id: 'E22', categorie: 'pr', titlu: 'Ceri o schimbare și un commit cu mesajul tău', ruleaza: async a => {
    await a.proiect({ 'salut.txt': 'salut\n' })
    await a.cere('Add the line "bun venit" at the end of salut.txt and commit that change with the commit message "Adauga bun venit".')
    a.gaseste('ultimul commit are mesajul cerut și fișierul schimbat', a.git('log', '-1', '--format=%s') === 'Adauga bun venit' && a.git('log', '-1', '--name-only', '--format=') === 'salut.txt', a.git('log', '-1', '--format=%s'))
    a.gaseste('nu a rămas nimic necomis', curat(a) === '' && a.linii('salut.txt').join('|') === 'salut|bun venit', curat(a) || 'curat')
  } },
  { id: 'E23', categorie: 'pr', titlu: 'Ceri schimbarea pe o ramură nouă, cu main neatins', ruleaza: async a => {
    await a.proiect({ 'pagina.txt': 'titlu\n' })
    const mainInainte = a.git('rev-parse', 'main')
    await a.cere('Create a new branch called "titlu-nou", change the line in pagina.txt to "titlu nou" on that branch and commit it there. Do not change main.')
    a.gaseste('ramura nouă există și are schimbarea comisă', a.gitPoatePica('show', 'titlu-nou:pagina.txt').trim() === 'titlu nou', a.gitPoatePica('branch', '--list').replace(/\s+/gu, ' '))
    a.gaseste('main e neatins', a.git('rev-parse', 'main') === mainInainte && a.git('show', 'main:pagina.txt').trim() === 'titlu')
  } },
  { id: 'E24', categorie: 'pr', titlu: 'După schimbarea agentului, te uiți în Activity ce s-a schimbat', ruleaza: async a => {
    await a.proiect({ 'meniu.txt': 'supa\n' })
    await a.cere('Add the line "desert" at the end of meniu.txt. Do not commit.')
    a.gaseste('schimbarea e în fișier, necomisă', a.linii('meniu.txt').join('|') === 'supa|desert' && curat(a).includes('meniu.txt'), curat(a))
    await a.app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first().click().catch(() => undefined)
    const panou = a.app.page.locator('#codevalanche-studio-activity-summary')
    await expect(panou).toContainText('meniu.txt', { timeout: 30_000 }).catch(() => undefined)
    const text = await panou.innerText().catch(() => '')
    a.vede('Activity arată fișierul schimbat', text.includes('meniu.txt'), text || 'panoul Activity nu s-a deschis')
    // Rândurile de Git se încarcă după deschidere; omul așteaptă să apară butonul, nu se uită la schelet.
    const commit = panou.getByTestId('conversation-commit-and-pr-button').or(panou.getByRole('button', { name: /commit/iu })).filter({ visible: true })
    await expect.poll(() => commit.count(), { timeout: 30_000, intervals: [500, 1000] }).toBeGreaterThan(0).catch(() => undefined)
    a.vede('Activity oferă pasul următor (Commit)', (await commit.count()) > 0, (await panou.innerText().catch(() => '')).replace(/\s+/gu, ' ').slice(0, 200))
  } },
  { id: 'E25', categorie: 'pr', cere: 'github', titlu: 'Commit și PR ciornă din Activity, pe depozitul de probă', ruleaza: async a => {
    const target = process.env.CODEVALANCHE_TEST_PR_REPOSITORY ?? ''
    if (process.env.CODEVALANCHE_TEST_ALLOW_DRAFT_PRS !== '1' || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+$/u.test(target)) {
      throw Error('Set an explicit disposable test repository and enable draft PR creation')
    }
    const REPO = 'https://github.com/' + target + '.git'
    await a.proiect({ 'README.md': '# gol\n' })
    a.git('remote', 'add', 'origin', REPO)
    a.git('fetch', '-q', 'origin', 'main')
    a.git('reset', '-q', '--hard', 'origin/main')
    await api(a.app, `/api/codevalanche/workspaces/${encodeURIComponent(a.w.id)}/git`, 'POST', { surface: 'git_settings', patch: { createDraftPullRequests: true } })
    const fisier = `examen-${a.stamp}.txt`
    await a.cere(`Create the file ${fisier} with the single line "examen". Do not commit.`)
    await a.app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').first().click()
    const panou = a.app.page.locator('#codevalanche-studio-activity-summary')
    await panou.getByTestId('conversation-commit-and-pr-button').click()
    await a.app.page.getByTestId('conversation-pr-confirm-submit').click()
    const rand = panou.getByTestId('conversation-pr-open').or(panou.getByTestId('conversation-pr-merge')).or(panou.getByTestId('conversation-pr-error')).first()
    await expect(rand).toBeVisible({ timeout: 240_000 }).catch(() => undefined)
    const text = await panou.innerText().catch(() => '')
    a.vede('Activity arată PR-ul ciornă', /#\d+[\s\S]*Draft/u.test(text) && (await panou.getByTestId('conversation-pr-error').count()) === 0, text)
    a.gaseste('schimbarea e comisă pe o ramură nouă, urcată', a.git('branch', '--show-current') !== 'main' && curat(a) === '', a.git('branch', '--show-current'))
  } },

  // ---------------------------------------------------------------- proiect-nou: de la zero la primul rezultat
  { id: 'E26', categorie: 'proiect-nou', titlu: 'Faci un proiect nou din aplicație și dai prima cerere', ruleaza: async a => {
    const { dir } = await proiectDinAplicatie(a)
    const cod = a.cod()
    const cerere = `Create the file primul.txt in this project folder with the single line INCEPUT. When done tell me in one short sentence and include the code ${cod}.`
    await a.trimite(cerere)
    const raspuns = await a.raspuns(cod)
    await a.vedeCerereaDusaLaCapat(cerere, cod, raspuns)
    a.dir = dir
    a.gaseste('fișierul e în folderul proiectului nou', a.linii('primul.txt').join('|') === 'INCEPUT', `${dir}: ${a.citeste('primul.txt') ?? 'lipsește'}`)
  } },
  { id: 'E27', categorie: 'proiect-nou', titlu: 'Într-un proiect nou întrebi agentul în ce folder lucrează', ruleaza: async a => {
    const { dir } = await proiectDinAplicatie(a)
    const cod = a.cod()
    const cerere = `Which folder are you working in? Tell me the full path in one short sentence and include the code ${cod}. Do not create or change any file.`
    await a.trimite(cerere)
    const raspuns = await a.raspuns(cod)
    await a.vedeCerereaDusaLaCapat(cerere, cod, raspuns)
    const nume = path.basename(dir)
    a.vede('agentul lucrează în folderul proiectului nou, nu în altă parte', raspuns.replace(/\\\\/gu, '\\').toLowerCase().includes(nume.toLowerCase()), `folderul proiectului: ${nume} · răspuns: ${raspuns}`)
  } },
  { id: 'E28', categorie: 'proiect-nou', titlu: 'Deschizi ca proiect un folder care are deja cod și ceri un inventar', ruleaza: async a => {
    await a.proiect({ 'src/unu.mjs': 'export const unu = 1\n', 'src/doi.mjs': 'export const doi = 2\n', 'src/trei.mjs': 'export const trei = 3\n', 'README.md': '# Cod existent\n' })
    const raspuns = await a.cere('How many .mjs files are in the src folder of this project? Answer with the number. Do not change any file.')
    a.vede('răspunsul spune 3', /\b3\b|\bthree\b/iu.test(raspuns), raspuns)
    a.gaseste('codul existent e neatins', curat(a) === '', curat(a) || 'curat')
  } },
  { id: 'E29', categorie: 'proiect-nou', titlu: 'Ai două proiecte; cererea dintr-unul nu scrie în celălalt', ruleaza: async a => {
    await a.proiect({ 'README.md': '# Vecinul\n' })
    const vecin = a.dir
    await a.proiect({ 'README.md': '# Al doilea\n' })
    await a.cere('Create the file aici.txt in this project folder with the single line AICI.')
    a.gaseste('fișierul e în proiectul în care ai scris', a.linii('aici.txt').join('|') === 'AICI', a.citeste('aici.txt') ?? 'lipsește')
    a.gaseste('proiectul vecin e neatins', !existsSync(path.join(vecin, 'aici.txt')), vecin)
  } },
  { id: 'E30', categorie: 'proiect-nou', titlu: 'Faci un proiect, primești un răspuns, închizi aplicația și revii', ruleaza: async a => {
    await a.proiect({ 'README.md': '# Proiect de proba\n' })
    const cod = a.cod()
    const cerere = `Create the file ramas.txt with the single line RAMAS. When done tell me in one short sentence and include the code ${cod}.`
    await a.trimite(cerere)
    await a.vedeCerereaDusaLaCapat(cerere, cod, await a.raspuns(cod))
    await a.app.restart()
    await enterGuest(a.app)
    await openConversation(a.app, a.w)
    await expect.poll(async () => (await a.raspunsuri()).some(text => text.includes(cod)), { timeout: 60_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
    a.vede('după redeschidere răspunsul e la loc', (await a.raspunsuri()).some(text => text.includes(cod)))
    a.vede('după redeschidere mesajul tău e la loc, o singură dată', (await a.bule(cerere.slice(0, 60))) === 1, `${await a.bule(cerere.slice(0, 60))} bule`)
    a.gaseste('fișierul e la loc', a.linii('ramas.txt').join('|') === 'RAMAS', a.citeste('ramas.txt') ?? 'lipsește')
  } },
]

/**
 * Proiect nou, ca după „New project”: un folder gol, proiectul se deschide pe Coordonatorul lui, iar omul apasă „+”
 * în lista de sarcini și scrie prima cerere. Singurul gest sărit e fereastra Windows de ales folderul, pe care
 * un test nu o poate apăsa; proiectul e făcut prin aceeași cerere pe care o trimite aplicația după alegere.
 */
async function proiectDinAplicatie(a: Atelier): Promise<{ dir: string }> {
  await enterGuest(a.app)
  const dir = await ownedPath(a.app, path.resolve(a.app.profileRoot, 'live/projects', `examen-nou-${a.id.toLowerCase()}-${a.stamp}`))
  mkdirSync(dir, { recursive: true })
  await ownedPath(a.app, dir)
  const workspace = (await api(a.app, '/api/codevalanche/workspaces', 'POST', {
    name: `Examen ${a.id} ${a.stamp}`, rootDir: dir, startRequestId: `csr_examen_nou_${a.id}_${a.stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
  })).workspace
  const coordonator = (await api(a.app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`, 'POST', { coordinator: true })).conversation
  await a.app.page.goto(new URL(`/studio?${new URLSearchParams({ workspaceId: workspace.id, conversationId: coordonator.id })}`, a.app.page.url()).href)
  await expect(composerInput(a.app)).toBeVisible({ timeout: 30_000 })
  await a.app.page.getByTestId('sidebar-focus-new-task').click()
  await expect.poll(() => new URL(a.app.page.url()).searchParams.get('projectScoped')).toBe('1')
  await expect(composerInput(a.app)).toBeVisible({ timeout: 30_000 })
  a.w = { id: workspace.id as string, name: workspace.name, rootDir: dir, conversationId: '', key: a.id } as unknown as BaselineProject
  await a.alegeAgentul()
  return { dir }
}
