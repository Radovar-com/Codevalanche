#!/usr/bin/env node
// Legile proiectului, pe scara gardurilor: unde stă fiecare și dacă gardul ei chiar există.
//
//   node scripts/disciplina/legi.mjs [--rev <commit>] [--repo <depozit>] [--fata-de <commit>] [--json]
//
// Oprește (ieșire 1) când:
//   - o lege spune că are gard, dar fișierul gardului nu există;
//   - un plafon e depășit (numărul poate doar să scadă);
//   - cu --fata-de: numărul e mai mare decât la baza schimbării, chiar dacă încape sub plafon;
//   - o componentă mare a crescut sau a apărut una nouă peste prag;
//   - cu --fata-de: un plafon a fost ridicat, o lege a dispărut sau a coborât o treaptă față de acel commit
//     (altfel plafonul se putea ridica în același commit cu codul care îl depășește).
//
// Un plafon numără una sau mai multe dintre:
//   model + cai                     rânduri găsite de `git grep -E`;
//   corp: "gol-sau-comentariu"      dintre rândurile găsite, doar blocurile al căror corp e gol sau numai comentarii;
//   liste: [{ fisier, cale }]       intrările din listele de excepții (JSON); „*” în cale ia toate valorile.
// Cu `peFisier: "<listă.json>"` plafonul se ține și pe fiecare fișier în parte: lista spune câte are voie
// fiecare, iar un fișier care nu e pe listă are voie zero. Așa o scădere dintr-un loc nu face loc unei
// creșteri în altul.
// `gard.istoricPeIntrare` verifică și istoricul fiecărei chei din listele de contoare ale legii.
// Tot aici se vede tabloul: câte legi stau pe fiecare treaptă.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verificaIstoriculListei } from './gard-nou.mjs'
import { bazaDeJudecat } from './gard-nou.mjs'

import { faraIdentitatiImport } from './identitati-import.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
export const TREPTE = ['memorie', 'regula-scrisa', 'proba', 'test', 'compilator']

export function citesteLegi(file = path.join(aici, 'legi.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).legi
}

/** Greșeli de formă ale registrului, fără să atingă depozitul. */
export function formaLegilor(legi) {
  const probleme = [], vazute = new Set()
  for (const lege of legi) {
    if (!/^[a-z0-9-]+$/.test(lege.id ?? '')) probleme.push(`id nepotrivit: ${lege.id}`)
    if (vazute.has(lege.id)) probleme.push(`id repetat: ${lege.id}`)
    vazute.add(lege.id)
    if (!TREPTE.includes(lege.treapta)) probleme.push(`${lege.id}: treaptă necunoscută „${lege.treapta}”`)
    if (!lege.lege) probleme.push(`${lege.id}: lipsește textul legii`)
    const areGard = Boolean(lege.gard?.fisiere?.length || lege.plafon || lege.linii)
    if (lege.plafon && !lege.plafon.model && !lege.plafon.liste?.length) probleme.push(`${lege.id}: plafonul nu spune ce numără`)
    if (lege.plafon && typeof lege.plafon.maxim !== 'number') probleme.push(`${lege.id}: plafonul nu are „maxim”`)
    if (lege.gard?.istoricPeIntrare && (!lege.plafon?.liste?.length
      || lege.plafon.liste.some(({ cale }) => !/^[\w-]+(?:\.[\w-]+)*\.\*$/u.test(cale)))) {
      probleme.push(`${lege.id}: istoricul pe intrare cere liste de contoare cu o cale terminată în .*`)
    }
    const peMasina = TREPTE.indexOf(lege.treapta) >= TREPTE.indexOf('proba')
    if (peMasina && !areGard) probleme.push(`${lege.id}: stă pe treapta „${lege.treapta}”, dar nu numește niciun gard`)
    if (!peMasina && !lege['urmatoarea-treapta']) probleme.push(`${lege.id}: nu spune cum urcă o treaptă`)
    if (lege.treapta === 'regula-scrisa' && !lege.unde) probleme.push(`${lege.id}: nu spune unde e scrisă`)
  }
  return probleme
}

/** Calea într-un JSON: „*” ia toate valorile, „#” numără cheile; la capăt, un număr se adună, iar o listă își dă lungimea. */
export function numaraLaCale(valoare, cale) {
  let acum = [valoare]
  for (const pas of cale ? cale.split('.') : []) acum = acum.flatMap(v => (v === null || typeof v !== 'object' ? [] : pas === '*' ? Object.values(v) : pas === '#' ? [Object.keys(v).length] : [v[pas]]))
  return acum.reduce((n, v) => n + (typeof v === 'number' ? v : Array.isArray(v) ? v.length : 0), 0)
}

function corpGol(randuri) {
  for (const rand of randuri) {
    const s = rand.trim()
    if (s.startsWith('}')) return true
    if (s && !/^(\/\/|\/\*|\*)/.test(s)) return false
  }
  return false
}

/**
 * Din ieșirea lui `git grep --null -n -A8 -E <model>`: câte blocuri deschise de `model` se închid fără
 * nimic altceva decât rânduri goale și comentarii. Prinde `catch {` cu acolada pe rândul următor și
 * `catch { // ignor`, pe care o căutare pe un singur rând nu le vede.
 */
export function numaraCorpuriGoale(iesire, model) {
  const cap = new RegExp(model)
  let numar = 0, bloc = null
  const inchide = () => { if (bloc && corpGol(bloc)) numar++; bloc = null }
  for (const rand of iesire.split('\n')) {
    if (!rand || rand === '--') { inchide(); continue }
    const text = rand.split('\0')[2] ?? ''
    if (cap.test(text)) { inchide(); bloc = [] } else if (bloc) bloc.push(text)
  }
  inchide()
  return numar
}

const masura = lege => JSON.stringify([lege.plafon?.model, lege.plafon?.cai, lege.plafon?.corp, lege.plafon?.liste, lege.plafon?.peFisier])

/** Registrul de acum față de cel de la un commit mai vechi: plafoanele pot doar să scadă. */
export function judecaRidicari(legi, vechi) {
  const probleme = [], note = [], dupaId = new Map(legi.map(l => [l.id, l]))
  for (const v of vechi) {
    const n = dupaId.get(v.id)
    if (!n) { probleme.push(`${v.id}: legea a dispărut din registru`); continue }
    if (TREPTE.indexOf(n.treapta) < TREPTE.indexOf(v.treapta)) probleme.push(`${v.id}: a coborât de pe treapta „${v.treapta}” pe „${n.treapta}”`)
    if (v.plafon) {
      if (!n.plafon) probleme.push(`${v.id}: plafonul a fost scos`)
      else if (masura(n) !== masura(v)) note.push(`${v.id}: felul de a număra s-a schimbat (plafon ${v.plafon.maxim} → ${n.plafon.maxim}); se judecă de un om`)
      else if (n.plafon.maxim > v.plafon.maxim) probleme.push(`${v.id}: plafonul a fost ridicat de la ${v.plafon.maxim} la ${n.plafon.maxim}`)
    }
    if (v.linii) {
      if (!n.linii) { probleme.push(`${v.id}: plafoanele pe rânduri au fost scoase`); continue }
      if (n.linii.prag > v.linii.prag) probleme.push(`${v.id}: pragul a fost ridicat de la ${v.linii.prag} la ${n.linii.prag}`)
      const cai = new Set([...Object.keys(v.linii.maxime), ...Object.keys(n.linii.maxime)])
      for (const cale of cai) {
        const maximVechi = v.linii.maxime[cale] ?? v.linii.prag
        const maximNou = n.linii.maxime[cale] ?? n.linii.prag
        if (maximNou > maximVechi) probleme.push(`${v.id}: plafonul lui ${cale} a fost ridicat de la ${maximVechi} la ${maximNou}`)
      }
    }
  }
  return { probleme, note }
}

export function judecaPlafon(lege, numar) {
  if (numar > lege.plafon.maxim) return { ok: false, mesaj: `${lege.id}: ${numar}, plafonul e ${lege.plafon.maxim}. ${lege.lege}` }
  return { ok: true, scade: numar < lege.plafon.maxim ? `${lege.id}: ${numar}, plafonul poate coborî de la ${lege.plafon.maxim}` : null }
}

/** Locul rămas liber sub plafon nu e loc de umplut: o schimbare nu lasă mai multe decât a găsit la bază. */
export function judecaCrestere(lege, numar, laBaza) {
  return numar > laBaza ? [`${lege.id}: a crescut de la ${laBaza} la ${numar} față de baza schimbării. ${lege.lege}`] : []
}

/** Plafonul pe fiecare fișier: `perechi` e ce s-a numărat ([fișier, număr]), `maxime` e lista. */
export function judecaPeFisier(lege, perechi, maxime) {
  const probleme = []
  let potCobori = 0
  for (const [fisier, numar] of perechi) {
    const maxim = maxime[fisier] ?? 0
    if (numar > maxim) probleme.push(maxim ? `${lege.id}: ${fisier} a crescut la ${numar} (plafonul lui e ${maxim}). ${lege.lege}` : `${lege.id}: ${fisier} are ${numar} și nu e pe listă. ${lege.lege}`)
    else if (numar < maxim) potCobori++
  }
  const gasite = new Set(perechi.map(([fisier]) => fisier))
  potCobori += Object.keys(maxime).filter(fisier => !gasite.has(fisier)).length
  return { probleme, scade: potCobori ? `${lege.id}: ${potCobori} fișiere au mai puține decât le dă lista; lista poate coborî` : null }
}

/** Lista pe fișiere de acum față de cea veche: niciun fișier nu primește mai mult, niciunul nou nu apare. */
export function judecaRidicariPeFisier(lege, maxime, vechi) {
  return Object.entries(maxime).filter(([fisier, maxim]) => maxim > (vechi[fisier] ?? 0))
    .map(([fisier, maxim]) => `${lege.id}: plafonul lui ${fisier} a fost ridicat de la ${vechi[fisier] ?? 0} la ${maxim}`)
}

/** `linii` și `liniiLaBaza`: fișier → număr de rânduri, acum și la baza schimbării. */
export function judecaLinii(lege, linii, liniiLaBaza) {
  const probleme = [], scad = []
  for (const [cale, numar] of Object.entries(linii)) {
    const maxim = lege.linii.maxime[cale]
    if (maxim === undefined) { if (numar > lege.linii.prag) probleme.push(`${lege.id}: ${cale} are ${numar} rânduri și nu e pe listă (pragul e ${lege.linii.prag})`) }
    else if (numar > maxim) probleme.push(`${lege.id}: ${cale} a crescut la ${numar} rânduri (plafonul ei e ${maxim})`)
    else {
      const numarLaBaza = liniiLaBaza?.[cale] ?? 0
      if (liniiLaBaza && numar > Math.max(lege.linii.prag, numarLaBaza)) {
        probleme.push(`${lege.id}: ${cale} a crescut de la ${numarLaBaza} la ${numar} rânduri față de baza schimbării`)
      } else if (numar < maxim) scad.push(`${lege.id}: ${cale} are ${numar}, plafonul poate coborî de la ${maxim}`)
    }
  }
  return { probleme, scad }
}

function masoara(repo, rev) {
  const git = argv => spawnSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  const numaraGrep = (model, cai, laRev = rev) => {
    const r = git(['grep', '-I', '-c', '-E', model, ...(laRev ? [laRev] : []), '--', ...cai])
    // git grep iese cu 1 când nu găsește nimic; orice altceva e o eroare adevărată.
    if (r.error || r.status > 1) throw new Error(`git grep a eșuat pentru „${model}”: ${r.error?.message ?? r.stderr.trim()}`)
    return r.stdout.split('\n').filter(Boolean).map(l => { const i = l.lastIndexOf(':'); return [l.slice(laRev ? laRev.length + 1 : 0, i), Number(l.slice(i + 1))] })
  }
  const citeste = (cale, laRev = rev) => {
    if (!laRev) return readFileSync(path.join(repo, cale), 'utf8')
    const r = git(['show', `${laRev}:${cale}`])
    if (r.status !== 0) throw new Error(`nu pot citi ${cale} la ${laRev}`)
    return r.stdout
  }
  // Listele și registrul acestui dosar citează chiar modelele căutate; nu se numără pe ele însele.
  const cai = plafon => [...plafon.cai, ':!scripts/disciplina']
  const dinGrep = plafon => {
    if (!plafon.model) return 0
    if (plafon.corp === 'identitati-import') {
      const model = new RegExp(plafon.model, 'u')
      return numaraGrep(plafon.model, cai(plafon)).reduce((total, [cale]) => {
        const text = faraIdentitatiImport(cale, citeste(cale))
        return total + text.split('\n').filter(rand => model.test(rand)).length
      }, 0)
    }
    if (plafon.corp !== 'gol-sau-comentariu') return numaraGrep(plafon.model, cai(plafon)).reduce((n, [, c]) => n + c, 0)
    const r = git(['grep', '-I', '-n', '--null', '-A8', '-E', plafon.model, ...(rev ? [rev] : []), '--', ...cai(plafon)])
    if (r.status > 1) throw new Error(`git grep a eșuat pentru „${plafon.model}”: ${r.stderr.trim()}`)
    return numaraCorpuriGoale(r.stdout, plafon.model)
  }
  return {
    exista: cale => (rev ? git(['cat-file', '-e', `${rev}:${cale}`]).status === 0 : git(['ls-files', '--error-unmatch', '--', cale]).status === 0),
    aparitii: plafon => dinGrep(plafon) + (plafon.liste ?? []).reduce((n, lista) => n + numaraLaCale(JSON.parse(citeste(lista.fisier)), lista.cale), 0),
    parti: plafon => Object.fromEntries((plafon.liste ?? []).map(lista => [lista.fisier, numaraLaCale(JSON.parse(citeste(lista.fisier)), lista.cale)])),
    peFisier: plafon => numaraGrep(plafon.model, cai(plafon)),
    maximePeFisier: (plafon, laRev = rev) => JSON.parse(citeste(plafon.peFisier, laRev)).fisiere,
    linii: (spec, laRev) => Object.fromEntries(numaraGrep('', spec.cai, laRev)),
    registrulLa: laRev => { try { return JSON.parse(citeste('scripts/disciplina/legi.json', laRev)).legi } catch { return null } },
    eCommit: laRev => git(['cat-file', '-e', `${laRev}^{commit}`]).status === 0,
  }
}

function verificaPlafoaneDinIstoric(repo, baza, liste) {
  // `initiala`: the list's history is read from that commit on (a new starting point the coordinator sets).
  for (const { fisier, cale, initiala } of liste) {
    const campuri = cale.slice(0, -2).split('.')
    const limite = document => {
      const numere = campuri.reduce((obiect, camp) => obiect?.[camp], document)
      if (!numere || typeof numere !== 'object' || Array.isArray(numere)
        || Object.values(numere).some(n => !Number.isSafeInteger(n) || n <= 0)) {
        throw new Error(`${fisier}: lista de contoare este invalidă`)
      }
      return numere
    }
    const lista = limite(JSON.parse(readFileSync(path.join(repo, fisier), 'utf8')))
    verificaIstoriculListei({ repo, cale: fisier, lista, baza, initiala, limite })
  }
}

function main(argv) {
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.resolve(opt('repo') ?? path.join(aici, '../..'))
  const rev = opt('rev')
  const legi = citesteLegi()
  const m = masoara(repo, rev)
  const probleme = formaLegilor(legi), note = [], cifre = {}, parti = {}
  const fataDeCerut = opt('fata-de')
  // Când plafoanele au fost pornite din nou după bază (config/rebazari-liste.json), se compară cu acea pornire.
  const fataDe = bazaDeJudecat(repo, fataDeCerut, 'legi')
  let legiLaBaza, masuraLaBaza
  const plafoaneLaBaza = new Map()
  // GitHub dă un șir de zerouri pentru „înainte” la o ramură nouă: acolo nu există cu ce compara.
  if (fataDe && !/^0+$/.test(fataDe)) {
    if (!m.eCommit(fataDe)) probleme.push(`--fata-de ${fataDe}: nu e un commit cunoscut aici`)
    else {
      const vechi = m.registrulLa(fataDe)
      if (vechi) {
        legiLaBaza = new Set(vechi.filter(lege => lege.linii).map(lege => lege.id))
        masuraLaBaza = masoara(repo, fataDe)
        for (const v of vechi) if (v.plafon) plafoaneLaBaza.set(v.id, v)
        const r = judecaRidicari(legi, vechi); probleme.push(...r.probleme); note.push(...r.note)
        for (const v of vechi) {
          const n = legi.find(lege => lege.id === v.id)
          if (!v.plafon?.peFisier || n?.plafon?.peFisier !== v.plafon.peFisier) continue
          try { probleme.push(...judecaRidicariPeFisier(n, m.maximePeFisier(n.plafon), m.maximePeFisier(v.plafon, fataDe))) } catch (cauza) { probleme.push(`${v.id}: lista pe fișiere nu a putut fi comparată (${String(cauza.message).split('\n')[0]})`) }
        }
      }
    }
  }
  for (const lege of legi) {
    for (const fisier of lege.gard?.fisiere ?? []) if (!m.exista(fisier)) probleme.push(`${lege.id}: gardul numit nu există: ${fisier}`)
    if (lege.plafon) {
      if (!rev && lege.gard?.istoricPeIntrare) {
        try { verificaPlafoaneDinIstoric(repo, fataDe, lege.plafon.liste) }
        catch (cauza) { probleme.push(`${lege.id}: ${cauza.message.split('\n')[0]}`) }
      }
      let numar
      try { numar = m.aparitii(lege.plafon) } catch (cauza) { probleme.push(`${lege.id}: nu a putut fi numărată (${String(cauza.message).split('\n')[0]})`); continue }
      cifre[lege.id] = numar
      if (lege.plafon.liste) parti[lege.id] = m.parti(lege.plafon)
      if (lege.plafon.peFisier) {
        try {
          const r = judecaPeFisier(lege, m.peFisier(lege.plafon), m.maximePeFisier(lege.plafon))
          probleme.push(...r.probleme); if (r.scade) note.push(r.scade)
        } catch (cauza) { probleme.push(`${lege.id}: lista pe fișiere nu a putut fi citită (${String(cauza.message).split('\n')[0]})`) }
      }
      const r = judecaPlafon(lege, numar)
      if (!r.ok) probleme.push(r.mesaj)
      else if (r.scade) note.push(r.scade)
      const veche = plafoaneLaBaza.get(lege.id)
      if (r.ok && veche && masura(veche) === masura(lege)) {
        try { probleme.push(...judecaCrestere(lege, numar, masuraLaBaza.aparitii(veche.plafon))) }
        catch (cauza) { probleme.push(`${lege.id}: nu a putut fi numărată la bază (${String(cauza.message).split('\n')[0]})`) }
      }
    }
    if (lege.linii) {
      const liniiLaBaza = legiLaBaza?.has(lege.id) ? m.linii(lege.linii, fataDe) : undefined
      const r = judecaLinii(lege, m.linii(lege.linii), liniiLaBaza)
      probleme.push(...r.probleme); note.push(...r.scad)
    }
  }
  const tablou = Object.fromEntries(TREPTE.map(t => [t, legi.filter(l => l.treapta === t).length]))
  if (argv.includes('--json')) console.log(JSON.stringify({ tablou, cifre, parti, probleme, note }, null, 1))
  else {
    for (const p of probleme) console.error(`OPRIT: ${p}`)
    for (const n of note) console.log(`NOTĂ: ${n}`)
    console.log(`Legi: ${legi.length}. ${TREPTE.map(t => `${t} ${tablou[t]}`).join(', ')}. ${probleme.length} probleme.`)
  }
  return probleme.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
