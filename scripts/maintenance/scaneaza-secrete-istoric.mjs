#!/usr/bin/env node
// Scanare DOAR ÎN CITIRE a istoricului rulărilor (agent-events-v2) după secrete rămase brute.
//
//   node scripts/maintenance/scaneaza-secrete-istoric.mjs --profil <calea profilului>
//
// De ce există (1.1.90.3): jurnalul păstrează exact bytes-urile din `tool.resolved` (diff-ul,
// previzualizarea diff-ului, preimaginea pentru Undo), pentru că mai multe verificări le leagă prin
// SHA-256. Pe ieșire sunt mascate; pe disc nu. Înainte de orice migrare trebuie știut CÂT e afectat.
//
// Reguli:
//   - Calea profilului e obligatorie; nu există cale implicită, ca să nu fie atins din greșeală
//     profilul real.
//   - Nu scrie nimic: fișierele se deschid doar pentru citire, nu se ia niciun lacăt și nu se
//     creează nimic în profil. Merge cu aplicația oprită (cu ea pornită, ultima linie poate fi
//     încă pe jumătate scrisă: se numără ca „necitită”).
//   - Ieșirea are DOAR numere și numele formelor din catalogul comun (contracts/redaction/shapes.json)
//     sau „assignment”. Nicio valoare, nicio parte din ea, niciun mesaj de eroare al parserului
//     (acela poate cita textul).
//
// Ce citește, sub <profil>/agent-events-v2: events.jsonl, copiile păstrate la compactare
// (events.compaction-rejected-backup.*), oricare alt *.jsonl în afară de jurnalul de audit, și
// arhivele *.jsonl.gz (membri gzip concatenați), inclusiv cele din subfoldere.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const CATALOG = path.resolve(aici, '../../contracts/redaction/shapes.json')

function eroare(cod) {
  process.stderr.write(`${cod}\n`)
  process.exit(2)
}

function citesteArgumente(argv) {
  const index = argv.indexOf('--profil')
  if (index === -1 || !argv[index + 1] || argv[index + 1].startsWith('--')) eroare('lipseste_--profil: dati calea profilului; nu exista cale implicita')
  const profil = path.resolve(argv[index + 1])
  const radacina = path.join(profil, 'agent-events-v2')
  if (!fs.existsSync(radacina) || !fs.statSync(radacina).isDirectory()) eroare('profil_fara_agent-events-v2')
  return { radacina }
}

/** Formele din catalogul comun: prefix + corp, cu pragul cel mai larg (și cel al fluxului vechi). */
function formeleCatalogului(catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))) {
  const forme = catalog.shapes.map((shape) => {
    const body = shape.stream?.body ?? shape.body
    const min = Math.min(shape.min, shape.stream?.min ?? shape.min)
    const clasa = catalog.bodyClasses[body]
    if (!clasa) throw new Error(`clasa_necunoscuta:${shape.name}`)
    const prefix = shape.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const repetare = shape.max ? `{${min},${shape.max}}` : `{${min},}`
    const dupa = shape.max ? `(?!${clasa})` : ''
    return { nume: shape.name, lungimePrefix: shape.prefix.length, tipar: new RegExp(`(?<![A-Za-z0-9_])${prefix}${clasa}${repetare}${dupa}`, 'g') }
  })
  return forme
}

// Aceeași familie ca pe ușa runs.read (http/runs/public.rs): NUME_API_KEY / TOKEN / SECRET / PASSWORD = valoare.
const ATRIBUIRE = /\b(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*(\\?["'])?([^\s"'`;,\\]{8,})/gi

/** Numele formelor găsite într-un text (o dată pe potrivire, fără suprapuneri). Nu întoarce valori. */
function formeGasite(text, forme) {
  const gasite = []
  for (const forma of forme) {
    forma.tipar.lastIndex = 0
    for (const potrivire of text.matchAll(forma.tipar)) {
      gasite.push({ start: potrivire.index, end: potrivire.index + potrivire[0].length, nume: forma.nume, lungimePrefix: forma.lungimePrefix })
    }
  }
  // Prefixul cel mai lung câștigă (sk-ant- înaintea lui sk-), apoi cel mai devreme.
  gasite.sort((a, b) => a.start - b.start || b.lungimePrefix - a.lungimePrefix || b.end - a.end)
  const pastrate = []
  let capat = -1
  for (const g of gasite) {
    if (g.start < capat) continue
    pastrate.push(g.nume)
    capat = g.end
  }
  ATRIBUIRE.lastIndex = 0
  for (const potrivire of text.matchAll(ATRIBUIRE)) {
    const valoare = potrivire[2]
    if (valoare === '[REDACTED]' || valoare.startsWith('$') || valoare.startsWith('<')) continue
    pastrate.push('assignment')
  }
  return pastrate
}

function texte(valoare, iesire = []) {
  if (typeof valoare === 'string') iesire.push(valoare)
  else if (Array.isArray(valoare)) for (const v of valoare) texte(v, iesire)
  else if (valoare && typeof valoare === 'object') for (const v of Object.values(valoare)) texte(v, iesire)
  return iesire
}

const CAMPURI = {
  diffArtifact: (output) => texte(output?.diffArtifact),
  unifiedDiffPreview: (output) => texte(output?.workspaceMutationAudit?.unifiedDiffPreview),
  undoPreimage: (output) => texte(output?.undoPreimage),
}

function fisiereDeCitit(radacina) {
  const lista = []
  const umbla = (folder) => {
    for (const intrare of fs.readdirSync(folder, { withFileTypes: true })) {
      const cale = path.join(folder, intrare.name)
      if (intrare.isSymbolicLink()) continue
      if (intrare.isDirectory()) { umbla(cale); continue }
      if (!intrare.isFile()) continue
      if (intrare.name === 'events.audit.jsonl') continue
      if (intrare.name.endsWith('.jsonl.gz')) lista.push({ cale, fel: 'arhiva' })
      else if (intrare.name.endsWith('.jsonl') || intrare.name.startsWith('events.compaction-rejected-backup.')) lista.push({ cale, fel: 'jurnal' })
    }
  }
  umbla(radacina)
  return lista.sort((a, b) => a.cale.localeCompare(b.cale))
}

export async function scaneaza(radacina, forme = formeleCatalogului()) {
  const rezultat = {
    fisiere: { jurnal: 0, arhiva: 0, necitite: 0 },
    linii: 0,
    liniiNecitite: 0,
    evenimenteToolResolved: 0,
    evenimenteCuGasiri: 0,
    campuri: Object.fromEntries(Object.keys(CAMPURI).map((camp) => [camp, { evenimente: 0, forme: {} }])),
  }
  for (const { cale, fel } of fisiereDeCitit(radacina)) {
    let flux
    try {
      const fisier = fs.createReadStream(cale, { flags: 'r' })
      flux = fel === 'arhiva' ? fisier.pipe(zlib.createGunzip()) : fisier
      const linii = readline.createInterface({ input: flux, crlfDelay: Infinity })
      for await (const linie of linii) {
        if (!linie.trim()) continue
        rezultat.linii += 1
        let eveniment
        try { eveniment = JSON.parse(linie) } catch { rezultat.liniiNecitite += 1; continue }
        if (eveniment?.kind !== 'tool.resolved') continue
        rezultat.evenimenteToolResolved += 1
        const output = eveniment.payload?.output
        let cuGasiri = false
        for (const [camp, extrage] of Object.entries(CAMPURI)) {
          const nume = extrage(output).flatMap((text) => formeGasite(text, forme))
          if (nume.length === 0) continue
          cuGasiri = true
          const tinta = rezultat.campuri[camp]
          tinta.evenimente += 1
          for (const n of nume) tinta.forme[n] = (tinta.forme[n] ?? 0) + 1
        }
        if (cuGasiri) rezultat.evenimenteCuGasiri += 1
      }
      rezultat.fisiere[fel] += 1
    } catch {
      // Fără mesajul erorii: poate cita conținut.
      rezultat.fisiere.necitite += 1
      flux?.destroy?.()
    }
  }
  return rezultat
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { radacina } = citesteArgumente(process.argv.slice(2))
  const rezultat = await scaneaza(radacina)
  process.stdout.write(`${JSON.stringify(rezultat, null, 2)}\n`)
}
