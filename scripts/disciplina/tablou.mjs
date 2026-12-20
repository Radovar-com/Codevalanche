#!/usr/bin/env node
// Tabloul de cifre al disciplinei: aceleași cifre, numărate la fel, la fiecare versiune.
//
//   node scripts/disciplina/tablou.mjs [--rev <commit>] [--repo <depozit>] [--json]
//
// Nu judecă și nu oprește nimic; doar adună ce numără celelalte comenzi din acest dosar,
// ca starea să se spună în cifre, nu în păreri. Cifrele care cer aplicația instalată
// (pași din Treapta 1 cu probă, secunde la pornire) nu sunt aici: vin din chitanța probei.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
const repo = path.resolve(opt('repo') ?? path.join(aici, '../..'))
const rev = opt('rev')

function comanda(script) {
  const r = spawnSync(process.execPath, [path.join(aici, script), '--repo', repo, ...(rev ? ['--rev', rev] : []), '--json'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  try { return JSON.parse(r.stdout) } catch { return null }
}
const git = args => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout : '' }
const liber = unitate => { try { const s = statfsSync(unitate); return Math.round((s.bavail * s.bsize) / 2 ** 30) } catch { return null } }

const legi = comanda('legi.mjs')
const texte = comanda('texte-rust.mjs')
const garduri = {}
const dosarGarduri = path.join(aici, 'garduri')
if (existsSync(dosarGarduri)) for (const f of readdirSync(dosarGarduri).filter(f => f.endsWith('.json'))) garduri[f.replace('.json', '')] = JSON.parse(readFileSync(path.join(dosarGarduri, f), 'utf8')).total

const coduri = comanda('coduri-eroare.mjs')
// Excepțiile gardurilor vechi, numărate cum le țin ele: fiecare fișier are forma lui.
const citeste = rel => { try { return JSON.parse(rev ? git(['show', `${rev}:${rel}`]) : readFileSync(path.join(repo, rel), 'utf8')) } catch { return null } }
const arhitectura = citeste('scripts/architecture/exceptions.json')
const configurare = citeste('scripts/configuration/exceptions.json')
const contracte = citeste('scripts/contracts/exceptions.json')
const exceptii = {
  arhitectura: Array.isArray(arhitectura) ? arhitectura.length : null,
  configurare: Array.isArray(configurare) ? configurare.reduce((n, e) => n + (e.occurrences ?? 0), 0) : null,
  contracte: Array.isArray(contracte) ? Object.fromEntries(contracte.map(e => [e.kind, e.ids?.length ?? 0])) : null,
}
// Fișierele de interfață peste 1000 de rânduri, numărate direct, nu din lista legii.
const mari = git(['grep', '-I', '-c', '', ...(rev ? [rev] : []), '--', 'app/**/*.tsx', 'components/**/*.tsx']).split('\n').filter(l => Number(l.slice(l.lastIndexOf(':') + 1)) > 1000).length

const tablou = {
  facut: new Date().toISOString(),
  coduriDeEroare: coduri ? { total: coduri.total, cunoscuteDeInterfata: coduri.cunoscute, necunoscute: coduri.necunoscute, pentruOm: coduri.pentruOm } : null,
  exceptii,
  fisiereMari: mari,
  commit: git(['rev-parse', '--short=10', rev ?? 'HEAD']).trim() || null,
  legi: legi?.tablou ?? null,
  legiCuProbleme: legi?.probleme?.length ?? null,
  plafoane: legi?.cifre ?? null,
  texteEnglezestiInRust: texte ? { total: texte.total, seAdreseazaCuiva: texte.parti?.pentruOm ?? null, noi: texte.noi.length } : null,
  avertismenteMostenite: garduri,
  atelier: { copiiDeLucru: git(['worktree', 'list']).split('\n').filter(Boolean).length, ramuri: git(['for-each-ref', 'refs/heads', '--format=x']).split('\n').filter(Boolean).length },
  gbLiberi: { C: liber('C:\\'), D: liber('D:\\') },
}

if (argv.includes('--json')) console.log(JSON.stringify(tablou, null, 1))
else {
  const rand = (ce, cat) => console.log(`${String(cat).padStart(8)}  ${ce}`)
  console.log(`Tabloul disciplinei · ${tablou.commit ?? 'fără commit'} · ${tablou.facut.slice(0, 16).replace('T', ' ')} UTC`)
  if (tablou.legi) { rand('legi doar în memoria agenților', tablou.legi.memorie); rand('legi păzite de mașină (probă, test, compilator)', tablou.legi.proba + tablou.legi.test + tablou.legi.compilator); rand('legi cu gardul rupt sau plafonul depășit', tablou.legiCuProbleme) }
  for (const [id, cat] of Object.entries(tablou.plafoane ?? {})) rand(`plafon: ${id}`, cat)
  if (tablou.texteEnglezestiInRust) { rand('propoziții englezești în Rust', tablou.texteEnglezestiInRust.total); rand('  din care noi față de listă', tablou.texteEnglezestiInRust.noi) }
  if (tablou.coduriDeEroare) { rand('coduri de eroare trimise de Rust', tablou.coduriDeEroare.total); rand('  din care necunoscute de interfață', tablou.coduriDeEroare.necunoscute); rand('  din care la care omul poate face ceva', tablou.coduriDeEroare.pentruOm) }
  rand('fișiere de interfață peste 1000 de rânduri', tablou.fisiereMari)
  rand('excepții: arhitectură', tablou.exceptii.arhitectura ?? '?'); rand('excepții: configurare', tablou.exceptii.configurare ?? '?')
  for (const [fel, cat] of Object.entries(tablou.exceptii.contracte ?? {})) rand(`excepții: contracte, ${fel}`, cat)
  for (const [gard, cat] of Object.entries(tablou.avertismenteMostenite)) rand(`avertismente moștenite: ${gard}`, cat)
  rand('copii de lucru', tablou.atelier.copiiDeLucru); rand('ramuri', tablou.atelier.ramuri)
  rand('GB liberi pe C:', tablou.gbLiberi.C ?? '?'); rand('GB liberi pe D:', tablou.gbLiberi.D ?? '?')
}
