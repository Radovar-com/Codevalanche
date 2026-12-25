import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { KNOWN_DEFECTS, dailyProbePublicationProblems, dailyProbeReceiptFileName, dailyProbeReceiptProblem, requirePreviousApp } from '../../scripts/release/daily-probe-gate.mjs'
import { scoateLegaturile } from '../../teste/zilnic/legaturi.mjs'
import { agentiAdevarati, faraFoldereleOmului } from '../../teste/zilnic/programe.mjs'
import { puncteDeProbat } from '../../teste/zilnic/puncte.mjs'
import { comparaViteza, MASURI } from '../../teste/zilnic/viteza.mjs'

const commit = 'a'.repeat(40), repoRoot = path.join(import.meta.dirname, '../..')
const verde = {
  schema: 'codevalanche.proba-zilnica@1', platforma: 'linux', commit, puncteDin: commit, arboreCurat: true, ok: true,
  aplicatie: { sha256: '1'.repeat(64) }, puncte: [{ id: 'oprire', ok: true }, { id: 'voce', ok: true }],
}

test('instalatorul cere proba zilnică verde pe exact aplicația și commitul lui', () => {
  const problema = schimbare => dailyProbeReceiptProblem({ receipt: { ...verde, ...schimbare }, commit, platform: 'linux', points: ['oprire', 'voce'], executableSha256: '1'.repeat(64) })
  assert.equal(problema({}), null)
  for (const [schimbare, spune] of [
    [{ commit: 'c'.repeat(40) }, /other_commit/u], [{ platforma: 'win32' }, /other_platform/u], [{ aplicatie: { sha256: '2'.repeat(64) } }, /other_executable/u],
    [{ puncteDin: 'c'.repeat(40) }, /points_not_from_this_commit/u], [{ arboreCurat: false }, /points_not_from_this_commit/u], [{ ok: false }, /probe_red/u],
    [{ puncte: [verde.puncte[0], { id: 'voce', ok: false }] }, /probe_red: voce/u], [{ puncte: [verde.puncte[0]] }, /points_missing: voce/u],
  ]) assert.match(problema(schimbare), spune)
  assert.match(dailyProbeReceiptProblem({ receipt: null, commit, platform: 'linux', points: ['voce'] }), /receipt_invalid/u)
  assert.match(dailyProbeReceiptProblem({ receipt: { ...verde, puncte: [] }, commit, platform: 'linux', points: [] }), /points_missing/u)
})

test('un defect cunoscut trece numai pe nume, numai în versiunea lui și niciodată la publicare', async t => {
  assert.deepEqual(KNOWN_DEFECTS, [], 'niciun defect cunoscut nu mai trece')
  const cunoscut = { version: '1.1.90+6', point: 'fisier-devreme', defect: 'enter-pierdut-la-incarcare' }
  const devreme = { id: 'fisier-devreme', ok: false, defect: cunoscut.defect }, oprire = { id: 'oprire', ok: true }
  const chitanta = schimbare => ({ ...verde, ok: false, aplicatie: { sha256: '1'.repeat(64), versiune: '1.1.90+6' }, puncte: [oprire, devreme], ...schimbare })
  const problema = (schimbare, knownDefects = [cunoscut]) => dailyProbeReceiptProblem({ receipt: chitanta(schimbare), commit, platform: 'linux', points: ['oprire', 'fisier-devreme'], knownDefects })
  assert.equal(problema({}), null)
  for (const [schimbare, spune] of [
    [{ aplicatie: { versiune: '1.1.90+7' } }, /probe_red: fisier-devreme/u], [{ aplicatie: { versiune: '1.1.91' } }, /probe_red: fisier-devreme/u], [{ aplicatie: undefined }, /probe_red: fisier-devreme/u],
    [{ puncte: [oprire, { id: 'fisier-devreme', ok: false }] }, /probe_red: fisier-devreme/u], [{ puncte: [oprire, { ...devreme, defect: 'altul' }] }, /probe_red: fisier-devreme/u],
    [{ puncte: [{ id: 'oprire', ok: false }, devreme] }, /probe_red: oprire$/u], [{ puncte: [{ ...oprire, ok: false, defect: cunoscut.defect }, devreme] }, /probe_red: oprire$/u],
    [{ puncte: [{ ...oprire, ok: false, neverificat: true }, devreme] }, /not_verified: oprire;/u], [{ puncte: [oprire, { id: 'fisier-devreme', ok: false, neverificat: true }] }, /not_verified: fisier-devreme;/u],
    [{ puncte: [{ ...oprire, ok: false, neverificat: true }, { id: 'fisier-devreme', ok: false }] }, /probe_red: oprire, fisier-devreme$/u],
    [{ puncte: [devreme] }, /points_missing: oprire/u], [{ ok: true }, /probe_red/u],
  ]) assert.match(problema(schimbare) ?? 'trecut', spune)
  assert.match(problema({}, KNOWN_DEFECTS), /probe_red: fisier-devreme/u)
  const folder = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-zilnic-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  for (const platforma of ['win32', 'linux']) writeFileSync(path.join(folder, dailyProbeReceiptFileName(platforma)), JSON.stringify(chitanta({ platforma, puncte: puncteDeProbat(platforma).map(({ id }) => id === 'fisier-devreme' ? devreme : { id, ok: true }) })))
  assert.deepEqual(await dailyProbePublicationProblems({ repoRoot, commit, folders: [folder] }), ['daily_probe_red: fisier-devreme', 'daily_probe_red: fisier-devreme'])
})

test('ce scriu cele două construiri nu murdărește copia din care pleacă, altfel chitanța lor e refuzată', () => {
  for (const folder of ['dist-tauri', 'dist-tauri-linux']) {
    const { status } = spawnSync('git', ['check-ignore', '-q', '--no-index', `${folder}/orice.json`], { cwd: repoRoot, windowsHide: true })
    assert.equal(status, 0, folder)
  }
})

test('publicarea cere chitanța fiecărei platforme', async t => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-zilnic-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const problems = () => dailyProbePublicationProblems({ repoRoot, commit, folders: [folder] })
  const scrie = platforma => writeFileSync(path.join(folder, dailyProbeReceiptFileName(platforma)), JSON.stringify({ ...verde, platforma, puncte: puncteDeProbat(platforma).map(({ id }) => ({ id, ok: true })) }))
  assert.equal((await problems()).length, 2)
  scrie('win32')
  assert.deepEqual(await problems(), [`daily_probe_receipt_missing: ${dailyProbeReceiptFileName('linux')}`])
  scrie('linux')
  assert.deepEqual(await problems(), [])
})

test('construirea spune de la început că lipsește versiunea dinainte', () => {
  assert.throws(() => requirePreviousApp({}), /previous_app_missing/u)
  assert.throws(() => requirePreviousApp({ CODEVALANCHE_DESKTOP_PREVIOUS_APP: path.join(repoRoot, 'nu-exista') }), /previous_app_missing/u)
})

test('conectarea după Guest se probează numai unde se poate, restul punctelor pe ambele platforme', () => {
  const [windows, linux] = ['win32', 'linux'].map(platforma => puncteDeProbat(platforma).map(punct => punct.id))
  assert.deepEqual(linux.filter(id => !windows.includes(id)), ['cont'])
  for (const id of ['codex', 'oprire', 'fisier', 'fisier-devreme', 'plus', 'pleaca', 'voce', 'spatiu', 'pornire', 'graba', 'actualizare']) assert.ok(windows.includes(id), id)
})

test('viteza: o încetinire adevărată se vede, o rundă proastă nu oprește un instalator', () => {
  const runda = pornire => ({ ...Object.fromEntries(MASURI.map(masura => [masura.id, 100])), pornire })
  const starea = (noi, vechi) => comparaViteza(noi.map((nou, i) => ({ noua: runda(nou), dinainte: runda(vechi[i]) }))).find(rand => rand.id === 'pornire').stare
  assert.equal(starea([4600, 4500, 4700], [3100, 3000, 3200]), 'lent')
  assert.equal(starea([3300, 3400, 3200], [3100, 3000, 3200]), 'bine')
  assert.equal(starea([9000, 3100, 3000], [3100, 3000, 3200]), 'bine', 'o singură rundă proastă')
  assert.equal(starea([4600, 4500, 3100, 4600, 3100], [3100, 3000, 3200, 3000, 3300]), 'neclar', 'crește la mijloc, dar nu în perechi')
  assert.equal(starea([3000, 3000, 3000], [4600, 4500, 4700]), 'bine', 'mai repede nu e o problemă')
  for (const lipsa of [undefined, null, NaN]) assert.throws(() => starea([3000, lipsa, 3000], [3100, 3000, 3200]), cauza => cauza.nemasurat === true && /pornirea/u.test(cauza.message))
  assert.throws(() => comparaViteza([]), /nu s-a putut măsura/u)
})

test('din profilul probei se scot numai legăturile, niciodată ce se află la capătul lor', t => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-zilnic-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const profil = path.join(folder, 'profil'), afara = path.join(folder, 'afara'), adanc = path.join(profil, 'live', 'worktrees', 'cod')
  mkdirSync(path.join(afara, 'pachet'), { recursive: true })
  mkdirSync(adanc, { recursive: true })
  writeFileSync(path.join(afara, 'pachet', 'index.js'), 'al omului')
  writeFileSync(path.join(adanc, 'ramas.txt'), 'al probei')
  symlinkSync(afara, path.join(adanc, 'node_modules'), 'junction')
  assert.deepEqual(scoateLegaturile(profil).map(una => una.cale), [path.join('live', 'worktrees', 'cod', 'node_modules')])
  assert.deepEqual(readdirSync(adanc), ['ramas.txt'])
  assert.ok(existsSync(path.join(afara, 'pachet', 'index.js')))
  assert.deepEqual(scoateLegaturile(profil), [])
  assert.deepEqual(scoateLegaturile(path.join(folder, 'nu-exista')), [])
})

test('aplicația de probă nu vede agenții adevărați ai omului', t => {
  const cale = String.raw`C:\Windows\System32;C:\Users\Om\AppData\Local\agy\bin;"c:\users\om\.local\bin";C:\Program Files\nodejs\;C:\Users\Omul\bin;;C:\Users\Om`
  assert.deepEqual(faraFoldereleOmului(cale, String.raw`C:\Users\Om`, path.win32), [String.raw`C:\Windows\System32`, 'C:\\Program Files\\nodejs\\', String.raw`C:\Users\Omul\bin`])
  const folder = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-zilnic-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  writeFileSync(path.join(folder, 'node.exe'), '')
  assert.deepEqual(agentiAdevarati([folder], ['.exe', '']), [])
  writeFileSync(path.join(folder, 'agy.exe'), '')
  writeFileSync(path.join(folder, 'codex'), '')
  assert.deepEqual(agentiAdevarati([folder], ['.exe', '']), [path.join(folder, 'agy.exe'), path.join(folder, 'codex')])
})
