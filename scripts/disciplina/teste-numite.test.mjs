import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { lipsa, surse, teste } from './teste-numite.mjs'

function depozit(t, fisiere) {
  const root = mkdtempSync(path.join(tmpdir(), 'teste-numite-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [cale, text] of Object.entries(fisiere)) {
    mkdirSync(path.dirname(path.join(root, cale)), { recursive: true })
    writeFileSync(path.join(root, cale), text)
  }
  return root
}

const harness = [
  'test("each migrated native tool", () => {',
  '  const tools = {',
  '    "unealta": "tests/unealta.test.mts",',
  '  }',
  '  const consumer = id === "unealta" ? "tests/consumator.test.mjs" : file',
  '})',
  'assertThrows("tests/a-different-suite.test.mts")',
  'run(["--test", "--test-concurrency=1", "tests/copil.test.mts"])',
].join('\n')

const toateListele = {
  'scripts/testing/verification-suites.json': JSON.stringify({ suites: {
    'test:a': { args: ['tests/suita.test.mts', '"tests/zona/*.test.mts"'] },
    'test:b': { shell: 'node --test tests/din-shell.test.mjs' },
  } }),
  'package.json': JSON.stringify({ scripts: { 'test:c': 'node --test tests/din-package.test.mjs' } }),
  '.github/workflows/ci.yml': 'jobs:\n  a:\n    run: node --test tests/din-workflow.test.mts\n#   - "tests/comentat.test.mts"\n',
  'tests/codevalanche-rust-satellite-harness.test.mts': harness,
  'tests/super-regression/manifest/feature-contracts.json': JSON.stringify({ contracts: [{ criticalScenarios: [{ test: 'tests/scenariu.test.mts' }] }] }),
  'scripts/test-platform-matrix.mjs': 'const files = [\n  "tests/matrice.test.mts",\n]\nif (x) files.push(\n  "tests/nativ.test.mts",\n)\n',
}

const numite = [
  'tests/suita.test.mts', 'tests/zona/*.test.mts', 'tests/din-shell.test.mjs', 'tests/din-package.test.mjs',
  'tests/din-workflow.test.mts', 'tests/unealta.test.mts', 'tests/consumator.test.mjs', 'tests/copil.test.mts',
  'tests/scenariu.test.mts', 'tests/matrice.test.mts', 'tests/nativ.test.mts',
]

test('citește fiecare listă și sare peste comentarii și nume de probă', t => {
  const root = depozit(t, toateListele)
  assert.deepEqual(teste(root).map(x => x.cale).sort(), [...numite].sort())
})

test('fiecare nume fără fișier, sau șablon fără potrivire, înroșește verificarea', t => {
  const root = depozit(t, toateListele)
  assert.deepEqual(lipsa(root).map(x => x.cale).sort(), [...numite].sort())
})

test('verde când toate fișierele există, și roșu din nou când lipsește unul', t => {
  const fisiere = { ...toateListele }
  for (const cale of numite) fisiere[cale.replaceAll('*', 'unu')] = ''
  const root = depozit(t, fisiere)
  assert.deepEqual(lipsa(root), [])
  rmSync(path.join(root, 'tests/scenariu.test.mts'))
  assert.deepEqual(lipsa(root), [{ lista: 'tests/super-regression/manifest/feature-contracts.json', cale: 'tests/scenariu.test.mts' }])
  rmSync(path.join(root, 'tests/zona/unu.test.mts'))
  assert.deepEqual(lipsa(root).map(x => x.cale), ['tests/zona/*.test.mts', 'tests/scenariu.test.mts'])
})

test('un contract cu proprietar sau sursă lipsă înroșește verificarea', t => {
  const cale = 'tests/super-regression/manifest/feature-contracts.json'
  const contract = { id: 'CF99', owner: 'lib/proprietar.ts', sourcePaths: ['lib/proprietar.ts', 'desktop/sursa.rs'], criticalScenarios: [{ test: 'tests/scenariu.test.mts' }] }
  const root = depozit(t, {
    [cale]: JSON.stringify({ contracts: [contract] }),
    'lib/proprietar.ts': '', 'desktop/sursa.rs': '', 'tests/scenariu.test.mts': '',
  })
  assert.deepEqual(surse(root).map(x => x.cale), ['lib/proprietar.ts', 'lib/proprietar.ts', 'desktop/sursa.rs'])
  assert.deepEqual(lipsa(root), [])
  rmSync(path.join(root, 'desktop/sursa.rs'))
  assert.deepEqual(lipsa(root), [{ lista: `${cale} › CF99 sourcePaths`, cale: 'desktop/sursa.rs' }])
  rmSync(path.join(root, 'lib/proprietar.ts'))
  assert.deepEqual(lipsa(root).map(x => x.lista), [`${cale} › CF99 owner`, `${cale} › CF99 sourcePaths`, `${cale} › CF99 sourcePaths`])
})

// Starea reală a depozitului o dă rularea scriptului în poartă; aici doar că listele reale sunt găsite.
test('pe acest depozit citește listele reale', () => {
  const liste = new Set(teste().map(x => x.lista.split(' ›')[0]))
  assert.ok(teste().length > 400)
  assert.ok(surse().length > 40)
  for (const l of ['verification-suites.json', 'tests/codevalanche-rust-satellite-harness.test.mts',
    'tests/super-regression/manifest/feature-contracts.json', 'scripts/test-platform-matrix.mjs']) assert.ok(liste.has(l), l)
})
