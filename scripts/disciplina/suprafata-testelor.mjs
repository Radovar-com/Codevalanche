#!/usr/bin/env node
// Teste șterse sau oprite față de baza schimbării.
//
//   node scripts/disciplina/suprafata-testelor.mjs --fata-de <commit>
//
// Un test care dispare, primește skip/todo/only, #[ignore] sau #[cfg(any())] oprește poarta. Un test mutat în
// alt fișier cu același nume nu e o pierdere. O scoatere voită se spune în mesajul commitului:
//   Removes-Test: <fișier>::<nume> — <motiv>
// Numărătoarea o face scripts/release/verify-codevalanche-test-surface-diff.mjs, pe toată schimbarea odată.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERIFICATOR = fileURLToPath(new URL('../release/verify-codevalanche-test-surface-diff.mjs', import.meta.url))
const nume = identitate => identitate.slice(identitate.indexOf('::') + 2)

/** Pierderile fără motiv: testele șterse care nu apar cu același nume în altă parte și cele oprite. */
export function pierderi({ results }) {
  const probleme = []
  for (const r of results) {
    const adaugate = r.added.map(nume)
    for (const { code, identities = [], moves = [] } of r.failures) {
      if (code === 'test_surface_move_mismatch') { probleme.push(...moves.map(m => `mutare declarată, dar negăsită: ${m.from} -> ${m.to}`)); continue }
      for (const identitate of identities) {
        if (code === 'test_surface_disabled') {
          // Un test nou, adăugat oprit, nu e o pierdere; numărul celor oprite îl țin plafoanele din legi.json.
          if (r.removed.includes(identitate)) probleme.push(`test oprit: ${identitate}`)
          continue
        }
        if (r.disabled.includes(identitate)) continue
        const i = adaugate.indexOf(nume(identitate))
        if (i >= 0) adaugate.splice(i, 1)
        else probleme.push(`test șters: ${identitate}`)
      }
    }
  }
  return probleme
}

function main(argv) {
  const opt = nume => { const i = argv.indexOf(nume); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const cerut = opt('--fata-de')
  if (!cerut || /^0+$/u.test(cerut)) { console.log('Suprafața testelor: fără bază, nu e cu ce compara.'); return 0 }
  const comun = spawnSync('git', ['merge-base', cerut, 'HEAD'], { cwd: repo, encoding: 'utf8' })
  if (comun.status !== 0) throw new Error(`--fata-de ${cerut}: nu are istoric comun cu HEAD`)
  const r = spawnSync(process.execPath, [VERIFICATOR, '--net', '--base', comun.stdout.trim()], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (!r.stdout.trim()) throw new Error(r.stderr.trim().split('\n')[0] || 'numărătoarea nu a răspuns')
  const probleme = pierderi(JSON.parse(r.stdout))
  for (const p of probleme) console.error(`OPRIT: ${p}`)
  console.log(`Suprafața testelor: ${probleme.length} teste șterse sau oprite fără motiv scris (Removes-Test).`)
  return probleme.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (cauza) { console.error(`OPRIT: suprafața testelor: ${cauza.message}`); process.exitCode = 1 }
}
