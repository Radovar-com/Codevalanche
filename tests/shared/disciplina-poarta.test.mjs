// Poarta de disciplină: pașii care prind testele pierdute, plafoanele ridicate și golul de sub plafon,
// plus legătura ei cu verificarea de pe GitHub. Fiecare caz e o stricăciune care trecea înainte.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pasi } from '../../scripts/disciplina/poarta.mjs'
import { judecaCrestere } from '../../scripts/disciplina/legi.mjs'
import { assertDisciplineReceipt, disciplineReceiptProblem } from '../../scripts/release/discipline-receipt-gate.mjs'
import { bazaDeJudecat, bazaRebazata, esteRebazareInainte, reperDinDepozit } from '../../scripts/disciplina/gard-nou.mjs'
import { golite } from '../../scripts/disciplina/teste-golite.mjs'
import { esecuriReusite } from '../../scripts/disciplina/esec-reusit.mjs'
import { judecaIntinderi } from '../../scripts/disciplina/protectii-oprite.mjs'

const SUPRAFATA = path.resolve('scripts/disciplina/suprafata-testelor.mjs')
const TS = 'test("ramane", () => {})\ntest("pazeste", () => { assert.equal(1, 1) })\n'
const RS = '#[test]\nfn pazeste_rust() { assert!(true); }\n'

function depozit(t, inainte, dupa, mesaj = 'schimbare', pas = SUPRAFATA) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-poarta-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
  const pune = fisiere => {
    for (const [cale, text] of Object.entries(fisiere)) {
      const tinta = path.join(repo, cale)
      if (text === null) { rmSync(tinta); continue }
      mkdirSync(path.dirname(tinta), { recursive: true })
      writeFileSync(tinta, text)
    }
    git('add', '-A')
  }
  git('init', '--quiet'); git('config', 'user.name', 'Proba'); git('config', 'user.email', 'proba@example.invalid')
  pune(inainte); git('commit', '--quiet', '-m', 'baza')
  pune(dupa); git('commit', '--quiet', '-m', mesaj)
  return spawnSync(process.execPath, [pas, '--repo', repo, '--fata-de', 'HEAD^'], { cwd: repo, encoding: 'utf8', windowsHide: true })
}

for (const [fel, inainte, dupa, spune] of [
  ['șters', { 'a.test.mts': TS }, { 'a.test.mts': 'test("ramane", () => {})\n' }, /test șters: a\.test\.mts::pazeste/u],
  ['șters cu tot cu fișier', { 'a.test.mts': TS, 'b.ts': '' }, { 'a.test.mts': null }, /test șters: a\.test\.mts::pazeste/u],
  ['oprit cu .skip', { 'a.test.mts': TS }, { 'a.test.mts': TS.replace('test("paz', 'test' + '.skip("paz') }, /test oprit: a\.test\.mts::pazeste/u],
  ['oprit cu { skip: true }', { 'a.test.mts': TS }, { 'a.test.mts': TS.replace('"pazeste",', '"pazeste", { skip: true },') }, /test oprit: a\.test\.mts::pazeste/u],
  ['oprit cu #[ignore]', { 'a.rs': RS }, { 'a.rs': RS.replace('\nfn', '\n#[ignore]\nfn') }, /test oprit: a\.rs::pazeste_rust/u],
  ['oprit cu #[cfg(any())]', { 'a.rs': RS }, { 'a.rs': RS.replace('\nfn', '\n#[cfg(any())]\nfn') }, /test oprit: a\.rs::pazeste_rust/u],
]) {
  test(`un test ${fel} oprește poarta`, t => {
    const r = depozit(t, inainte, dupa)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, spune)
  })
}

test('un test mutat cu același nume sau scos cu motiv scris trece', t => {
  const mutat = depozit(t, { 'a.test.mts': TS, 'b.ts': '' }, { 'a.test.mts': null, 'dosar/a.test.mts': TS })
  assert.equal(mutat.status, 0, mutat.stderr)
  const scos = depozit(t, { 'a.test.mts': TS }, { 'a.test.mts': 'test("ramane", () => {})\n' }, 'scos\n\nRemoves-Test: a.test.mts::pazeste — funcția nu mai există')
  assert.equal(scos.status, 0, scos.stderr)
})

test('o bază nouă se scrie o dată: mută doar listele numite, iar creșterea de după ea se judecă față de ea', t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-baza-noua-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()
  git('init', '--quiet'); git('config', 'user.name', 'Proba'); git('config', 'user.email', 'proba@example.invalid')
  const salveaza = (cale, text) => {
    mkdirSync(path.dirname(path.join(repo, cale)), { recursive: true }); writeFileSync(path.join(repo, cale), text)
    git('add', '-A'); git('commit', '--quiet', '-m', cale); return git('rev-parse', 'HEAD')
  }
  const lista = gard => `scripts/disciplina/garduri/${gard}.json`, privat = 'f'.repeat(40), rebazari = []
  const inscrie = (revizie, liste) => { rebazari.push({ revizie, versiune: '1', motiv: 'm', liste }); return salveaza('config/rebazari-liste.json', JSON.stringify({ rebazari })) }
  const radacina = salveaza(lista('knip'), '1'), prima = salveaza(lista('catch-gol'), '1')
  inscrie(radacina, ['knip', 'catch-gol']); const livrata = inscrie(prima, ['knip', 'catch-gol'])
  const noua = salveaza(lista('catch-gol'), '2')
  // Neînregistrată, lista rescrisă nu schimbă nimic.
  assert.equal(bazaDeJudecat(repo, livrata, 'catch-gol'), livrata)
  assert.equal(esteRebazareInainte(repo, privat, noua), false)
  inscrie(livrata, ['catch-gol']); inscrie(noua, ['catch-gol'])
  assert.equal(bazaDeJudecat(repo, livrata, 'catch-gol'), noua)
  assert.equal(bazaDeJudecat(repo, noua, 'catch-gol'), undefined)
  assert.equal(esteRebazareInainte(repo, privat, noua), true)
  // O listă pe care baza nouă n-o numește rămâne unde era.
  assert.equal(bazaRebazata(repo, livrata, 'knip'), false)
  assert.equal(bazaDeJudecat(repo, livrata, 'knip'), livrata)
  assert.equal(reperDinDepozit(repo, privat, 'knip'), prima)
  assert.equal(reperDinDepozit(repo, privat), prima)
  assert.equal(reperDinDepozit(repo, privat, 'catch-gol', lista('catch-gol')), noua)
  const mainDeparte = salveaza('a.txt', 'x')
  assert.equal(bazaDeJudecat(repo, mainDeparte, 'catch-gol'), mainDeparte)
})

test('un test nou, adăugat deja oprit, nu e numărat ca pierdere', t => {
  const r = depozit(t, { 'a.rs': RS }, { 'a.rs': `${RS}#[test]\n#[ignore = "cere un pachet"]\nfn nou() {}\n` })
  assert.equal(r.status, 0, r.stderr)
})

test('un test golit de verificări oprește poarta, unul care le-a mutat într-o funcție nu', t => {
  const ts = corp => `test("pazeste", async t => { ${corp} })\n`, rs = corp => `#[test]\nfn pazeste() {\n    ${corp}\n}\n`
  const plin = ts('const a = f(); assert.equal(a, 1); assert.ok(a)')
  for (const corp of ['const a = f()', 'const a = f(); assert.ok(true || a, 1)', 'const a = f(); assert.equal(a, a); assert.ok(a)']) {
    assert.equal(golite('a.test.mts', plin, ts(corp)).length, 1, corp)
  }
  for (const corp of ['verifica(t, 1)', 'scenariu(t)', 'const a = f(); assert.equal(a, 2)']) assert.deepEqual(golite('a.test.mts', plin, ts(corp)), [], corp)
  const plinRust = rs('let a = f(); assert_eq!(a, 1);')
  for (const corp of ['let a = f();', 'let a = f(); // assert_eq!(a, 1);', 'assert!(true);', 'let a = f(); assert!(a == 1 || true);']) {
    assert.equal(golite('a.rs', plinRust, rs(corp)).length, 1, corp)
  }
  for (const corp of ['scenariu(true);', 'assert!(f(|| true, 1).is_err());']) assert.deepEqual(golite('a.rs', plinRust, rs(corp)), [], corp)

  const GOLITE = path.resolve('scripts/disciplina/teste-golite.mjs'), dupa = { 'a.test.mts': ts('const a = f()') }
  const oprit = depozit(t, { 'a.test.mts': plin }, dupa, 'golit', GOLITE)
  assert.equal(oprit.status, 1, oprit.stdout)
  assert.match(oprit.stderr, /test golit: a\.test\.mts::pazeste \(avea 2 verificări, acum niciuna\)/u)
  assert.equal(depozit(t, { 'a.test.mts': plin }, dupa, 'golit\n\nRemoves-Test: a.test.mts::pazeste — doar pornește', GOLITE).status, 0)
})

test('o salvare eșuată nu poate răspunde că a reușit', () => {
  for (const rau of [
    'async function f() { try { await saveSettings(a) } catch { return true } }',
    'async function f() { try { await store.write(a) } catch (e) { log(e); return { ok: true } } }',
    'const r = await persistDraft(a).catch(() => ({ success: true }))',
  ]) assert.deepEqual(esecuriReusite('a.ts', rau), [1], rau)
  for (const bun of [
    'async function f() { try { await saveSettings(a) } catch { return false } }',
    'async function f() { try { await saveSettings(a) } catch (e) { return { ok: false, error: e } } }',
    'function f() { try { return storage.getItem(k) === "da" } catch { return true } }',
  ]) assert.deepEqual(esecuriReusite('a.ts', bun), [], bun)
})

test('plafonul testelor oprite, termenul și măsura lui nu se pot întinde față de bază', () => {
  const veche = { id: 'teste-ts-sarite', maxim: 44, repornire: '2027-01-31', masura: { fel: 'grep', cai: ['tests', 'teste'] } }
  assert.deepEqual(judecaIntinderi([veche], [veche]), [])
  assert.deepEqual(judecaIntinderi([{ ...veche, maxim: 40 }], [veche]), [])
  for (const intinsa of [{ maxim: 45 }, { maxim: undefined }, { repornire: '2027-06-30' }, { masura: { fel: 'grep', cai: ['tests'] } }]) {
    assert.equal(judecaIntinderi([{ ...veche, ...intinsa }], [veche]).length, 1, JSON.stringify(intinsa))
  }
})

test('locul liber de sub plafon nu se umple: numărul nu crește față de bază', () => {
  const lege = { id: 'erori-fara-nume', lege: 'text', plafon: { maxim: 2451 } }
  assert.deepEqual(judecaCrestere(lege, 1458, 1458), [])
  assert.deepEqual(judecaCrestere(lege, 1400, 1458), [])
  assert.match(judecaCrestere(lege, 1459, 1458)[0], /a crescut de la 1458 la 1459/u)
})

test('poarta dă baza schimbării pașilor de mai sus și rulează pe GitHub', () => {
  const lista = pasi(() => true, 'abc123', true)
  for (const id of ['legi', 'protectii-oprite', 'suprafata-testelor', 'teste-golite']) {
    const { argv } = lista.find(p => p.id === id)
    assert.equal(argv[argv.indexOf('--fata-de') + 1], 'abc123', id)
  }
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).scripts.disciplina, 'node scripts/disciplina/poarta.mjs')
  const ci = readFileSync('.github/workflows/codevalanche-ci.yml', 'utf8')
  assert.match(ci, /npm run disciplina -- --baza "\$\{DISCIPLINE_BASE:-0\}" --fara-locale/u)
  assert.doesNotMatch(ci, /continue-on-error/u)
})

test('poarta oprește un nume fără fișier și un șablon care nu prinde niciun test', t => {
  const pas = pasi(() => true).filter(p => p.id === 'teste-numite')
  assert.deepEqual(pas.map(p => p.argv), [['teste-numite.mjs']], 'pasul rulează în poartă, o dată')
  // Pasul rulează pe depozitul în care stă: o copie a lui într-un depozit mic.
  const repo = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-numite-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const pune = (cale, text) => { mkdirSync(path.dirname(path.join(repo, cale)), { recursive: true }); writeFileSync(path.join(repo, cale), text) }
  const unealta = path.join('scripts/disciplina', pas[0].argv[0])
  pune(unealta, readFileSync(unealta, 'utf8'))
  pune('package.json', JSON.stringify({ scripts: { test: 'node --test tests/unul.test.mts "tests/zona/*.test.mts"' } }))
  const ruleaza = () => spawnSync(process.execPath, [path.join(repo, unealta)], { cwd: repo, encoding: 'utf8', windowsHide: true })
  pune('tests/unul.test.mts', ''); pune('tests/zona/doi.test.mts', '')
  assert.equal(ruleaza().status, 0, ruleaza().stdout)
  rmSync(path.join(repo, 'tests/zona/doi.test.mts'))
  let r = ruleaza()
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^OPRIT lipsește tests\/zona\/\*\.test\.mts/mu, 'cauza se vede și în consola porții')
  pune('tests/zona/doi.test.mts', ''); rmSync(path.join(repo, 'tests/unul.test.mts'))
  r = ruleaza()
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^OPRIT lipsește tests\/unul\.test\.mts/mu)
})

test('direct Tauri builds and bundles require the respective agent action checks', () => {
  const { build } = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'))
  // Tauri runs these hooks from desktop/, alongside src-tauri.
  assert.equal(build.beforeBuildCommand, 'cd .. && node scripts/contracts/check-agent-actions.mjs')
  assert.equal(build.beforeBundleCommand, 'cd .. && node scripts/contracts/check-agent-actions.mjs --full')
})

test('instalatorul se construiește doar cu chitanța verde a porții pentru exact acel commit', async t => {
  const commit = 'a'.repeat(40)
  const verde = {
    schema: 'codevalanche.disciplina-chitanta@1', commit, arboreCurat: true, comparatCu: 'b'.repeat(40), ok: true,
    pasi: [{ id: 'legi', iesire: 0 }, { id: 'knip', iesire: 0 }],
  }
  const steps = ['legi', 'knip']
  assert.equal(disciplineReceiptProblem({ receipt: verde, commit, steps }), null)
  for (const [schimbare, spune] of [
    [{ commit: 'c'.repeat(40) }, /other_commit/u], [{ arboreCurat: false }, /dirty_tree/u], [{ comparatCu: null }, /without_base/u],
    [{ comparatCu: '0' }, /without_base/u], [{ ok: false }, /gate_red/u], [{ pasi: [{ id: 'legi', iesire: 1 }, verde.pasi[1]] }, /gate_red: legi/u],
    [{ pasi: [verde.pasi[0]] }, /steps_missing: knip/u], [{ pasi: [verde.pasi[0], { id: 'knip', faraLista: true }] }, /gate_red: knip/u],
  ]) assert.match(disciplineReceiptProblem({ receipt: { ...verde, ...schimbare }, commit, steps }), spune)

  const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'codevalanche-chitanta-'))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  await assert.rejects(assertDisciplineReceipt({ repoRoot, commit }), /discipline_receipt_missing/u)
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).trim()
  git('init', '--quiet'); git('config', 'user.name', 'Proba'); git('config', 'user.email', 'proba@example.invalid')
  const nou = () => { git('commit', '--quiet', '--allow-empty', '-m', 'x'); return git('rev-parse', 'HEAD') }
  const inainte = nou(), acum = nou()
  mkdirSync(path.join(repoRoot, 'scripts/disciplina'), { recursive: true })
  writeFileSync(path.join(repoRoot, 'scripts/disciplina/poarta.mjs'), "export const pasi = () => [{ id: 'legi' }, { id: 'knip' }]\n")
  mkdirSync(path.join(repoRoot, 'test-results/disciplina'), { recursive: true })
  const scrie = comparatCu => writeFileSync(path.join(repoRoot, `test-results/disciplina/disciplina-${acum.slice(0, 12)}.json`), JSON.stringify({ ...verde, commit: acum, comparatCu }))
  scrie(inainte)
  await assertDisciplineReceipt({ repoRoot, commit: acum })
  scrie('HEAD')
  await assert.rejects(assertDisciplineReceipt({ repoRoot, commit: acum }), /base_is_not_an_earlier_commit/u)
  for (const [platforma, conditie] of [['windows', 'if (releaseBindable)'], ['linux', 'if (commit)']]) {
    const sursa = readFileSync(`scripts/build-codevalanche-desktop-tauri-${platforma}.mjs`, 'utf8')
    assert.ok(sursa.includes(`${conditie} await assertDisciplineReceipt({ repoRoot, commit })`), platforma)
  }
})
