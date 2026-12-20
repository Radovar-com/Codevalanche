// The voice regression probe (24 Nov 2026): voice gets no new work until Treapta 1 is done, but its proof stays,
// so a change elsewhere (or a voice fix: VOCE-AUDIT-24n 0001–0004, PRIVACY-TRUTH 0006) does not break dictation.
//
// It runs, one file at a time, the tests that already exercise dictation with a fake audio source, never the
// person's microphone and never a real speech provider:
//   start and stop of dictation, and the microphone released at the end
//   grey interim words becoming final text, with no word lost or doubled
//   each phrase following the settings as they are now; requests that never follow a redirect
// A listed file that is missing is a red, not a skip: `node --test` only prints "Could not find" for a wrong
// name and goes on, which would make this probe pass by testing nothing.
//
// Usage:
//   node teste/voce/regresie-dictare.mjs                      exit 0 only when every listed file ran and passed
//   node teste/voce/regresie-dictare.mjs --json inainte.json  also writes the result of each file
//   node teste/voce/regresie-dictare.mjs --fata-de inainte.json
//        the regression question: exit 1 when a file that passed before does not pass now, or passes fewer
//        tests. Files that were red before are listed apart, as red before too; they are not made green.
// On the 1.1.75 head (24 Nov 2026) 11 of 14 files pass (128 tests) and 3 time out in the mounted browser, in the
// builder's full checkout as well. Run it before and after a voice patch and compare.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export const FISIERE = [
  // dictation: start, stop, interim to final, the composer's draft
  'tests/voice/codevalanche-composer-live-dictation-draft.test.mts',
  'tests/voice/codevalanche-live-dictation-overlay-value-authority.test.mts',
  // dictation and Send, dictation and the conversation it belongs to
  'tests/codevalanche-voice-dictation-real-submit-race.test.mts',
  'tests/codevalanche-voice-dictation-conversation-isolation.test.mts',
]

/** Runs each file on its own and says, for each, passed / failed / missing, with the counts node printed. */
export function ruleaza({ files = FISIERE, root = ROOT, run = file => spawnSync(process.execPath, ['--test', '--test-concurrency=1', file], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10 * 60_000 }) } = {}) {
  return files.map(file => {
    if (!existsSync(path.join(root, file))) return { file, fel: 'lipsa', trecute: 0, picate: 0 }
    const result = run(file)
    const count = label => Number(new RegExp(`^(?:ℹ|#) ${label} (\\d+)`, 'mu').exec(result.stdout ?? '')?.[1] ?? 0)
    const trecute = count('pass'), picate = count('fail')
    const fel = result.status === 0 && picate === 0 && trecute > 0 ? 'trecut' : result.status === 0 && trecute === 0 ? 'fara-teste' : 'picat'
    return { file, fel, trecute, picate }
  })
}

export function verdict(results) {
  const red = results.filter(result => result.fel !== 'trecut')
  return { ok: results.length > 0 && red.length === 0, red }
}

/** What got worse since `before`: a file that passed and no longer does, or passes fewer tests. */
export function regresii(before, now) {
  const earlier = new Map(before.map(result => [result.file, result]))
  const worse = [], redBefore = []
  for (const result of now) {
    const was = earlier.get(result.file)
    if (!was) { if (result.fel !== 'trecut') worse.push({ ...result, inainte: 'nou' }); continue }
    if (was.fel === 'trecut' && (result.fel !== 'trecut' || result.trecute < was.trecute)) worse.push({ ...result, inainte: `${was.fel}, ${was.trecute} trecute` })
    else if (was.fel !== 'trecut' && result.fel !== 'trecut') redBefore.push(result)
  }
  for (const was of before) if (!now.some(result => result.file === was.file)) worse.push({ file: was.file, fel: 'scos-din-lista', trecute: 0, picate: 0, inainte: was.fel })
  return { ok: worse.length === 0, worse, redBefore }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = name => { const at = process.argv.indexOf(name); return at >= 0 ? process.argv[at + 1] : null }
  const results = ruleaza()
  const v = verdict(results)
  for (const result of results) console.log(`${result.fel === 'trecut' ? 'verde' : 'ROȘU '} ${result.file} · ${result.fel}${result.fel === 'lipsa' ? '' : ` · ${result.trecute} trecute, ${result.picate} picate`}`)
  if (arg('--json')) writeFileSync(arg('--json'), JSON.stringify(results, null, 2) + '\n')
  if (arg('--fata-de')) {
    const compared = regresii(JSON.parse(readFileSync(arg('--fata-de'), 'utf8')), results)
    for (const result of compared.redBefore) console.log(`  roșu și înainte: ${result.file}`)
    for (const result of compared.worse) console.log(`  MAI RĂU: ${result.file} · acum ${result.fel}, ${result.trecute} trecute · înainte ${result.inainte}`)
    console.log(compared.ok ? 'VOCE față de înainte: NIMIC STRICAT' : `VOCE față de înainte: ${compared.worse.length} fișiere mai rău`)
    process.exit(compared.ok ? 0 : 1)
  }
  console.log(v.ok ? `VOCE: VERDE · ${results.length} fișiere, ${results.reduce((sum, result) => sum + result.trecute, 0)} teste` : `VOCE: ROȘU · ${v.red.length} din ${results.length} fișiere`)
  process.exit(v.ok ? 0 : 1)
}
