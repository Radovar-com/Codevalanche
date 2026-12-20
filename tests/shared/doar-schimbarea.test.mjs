// Alegerea testelor atinse de o schimbare: pe importuri, pe nume, iar o schimbare comună nu se ghicește.
import assert from 'node:assert/strict'
import test from 'node:test'
import { alege, cereri, loturiTeste } from '../../scripts/testing/doar-schimbarea.mjs'

const fisiere = {
  'lib/zona/adanc.ts': 'export const a = 1',
  'lib/zona/mijloc.ts': 'import { a } from "./adanc.ts"\nexport const b = a',
  'lib/zona/index.ts': 'export { b } from "./mijloc.ts"',
  'app/ecran/Pagina.tsx': 'import { b } from "@/lib/zona/index.ts"\nexport const P = () => b',
  'lib/alta/singura.ts': 'export const z = 0',
  'tests/zona/prin-import.test.mts': 'import { P } from "../../app/ecran/Pagina.tsx"',
  'tests/zona/prin-tip.test.mts': 'import type { b } from "../../lib/zona/mijloc.ts"',
  'tests/zona/montat.test.mts': 'const modules = { "../../lib/zona/adanc.ts": "exports.a = 2" }',
  'tests/alta/neatins.test.mts': 'import { z } from "../../lib/alta/singura.ts"',
}

test('un fișier schimbat alege testele care ajung la el prin importuri la rulare și pe cele care îl pomenesc; doar prin tipuri, nu', () => {
  const r = alege(fisiere, ['lib/zona/adanc.ts'])
  assert.deepEqual([...r.teste.keys()].sort(), ['tests/zona/montat.test.mts', 'tests/zona/prin-import.test.mts'])
  assert.equal(r.teste.get('tests/zona/prin-import.test.mts'), 'importă lib/zona/adanc.ts')
  assert.equal(r.teste.get('tests/zona/montat.test.mts'), 'pomenește adanc.ts')
})

test('un test schimbat se alege singur; o zonă neatinsă nu aduce nimic', () => {
  assert.deepEqual([...alege(fisiere, ['tests/alta/neatins.test.mts']).teste.keys()], ['tests/alta/neatins.test.mts'])
  assert.deepEqual([...alege(fisiere, ['docs/ceva.md']).teste.keys()], [])
})

test('package.json, blocarea sau configurarea comună nu au un set mic: comanda spune asta, nu ghicește', () => {
  assert.deepEqual(alege(fisiere, ['package.json', 'lib/zona/adanc.ts']), { comuna: ['package.json'] })
  assert.deepEqual(alege(fisiere, ['tsconfig.json']), { comuna: ['tsconfig.json'] })
  const gard = 'tests/shared/disciplina-knip.test.mjs'
  const f = { ...fisiere, [gard]: 'readFileSync(path.join(repo, "knip.jsonc"), "utf8")' }
  assert.deepEqual([...alege(f, ['knip.jsonc']).teste.keys()], [gard])
})

test('schimbarea aliasurilor din pachet alege intrarea și testele explicite active, fără suita globală', () => {
  const intrare = 'tests/shared/doar-schimbarea.test.mjs'
  const f = { ...fisiere, [intrare]: 'export {}' }
  const inainte = { name: 'exemplu', scripts: { test: 'npm run tot', vechi: 'node --test tests/alta/neatins.test.mts' } }
  const actual = { scripts: { test: 'npm test', nou: 'node --test "tests/zona/prin-import.test.mts" "tests/**/*.test.mts"' }, name: 'exemplu' }
  const pachet = { inainte: JSON.stringify(inainte), actual: JSON.stringify(actual) }
  assert.deepEqual([...alege(f, ['package.json'], { pachet }).teste.keys()].sort(), [
    intrare, 'tests/zona/prin-import.test.mts',
  ])
  const dep = { ...pachet, actual: JSON.stringify({ ...actual, dependencies: { a: '2.0.0' } }) }
  assert.deepEqual(alege(f, ['package.json'], { pachet: dep }), { comuna: ['package.json'] })
})

test('un test poate depinde de date comune printr-un import sau de o sursă ștearsă', () => {
  const f = {
    'lib/runner.ts': 'import settings from "./scoped.json" with { type: "json" }; import { foo } from "./sters.js";',
    'tests/zona/runner.test.mts': 'import "../../lib/runner.ts"',
    'tests/zona/sters.test.mts': 'export {}',
    'scripts/preload-config.mjs': 'import "./data/preparer.json" with { type: "json" }',
    'scripts/prepare-contained-fs-test-probe.mjs': 'import "./preload-config.mjs"',
  }
  for (const cale of ['lib/scoped.json', 'lib/sters.ts']) {
    assert.deepEqual([...alege(f, [cale]).teste.keys()], ['tests/zona/runner.test.mts'])
  }
  assert.deepEqual(alege(f, ['scripts/data/preparer.json']), { comuna: ['scripts/data/preparer.json'] })
})

test('referințele trimit la calea precisă și nu urmăresc nume comune sau ambigue', () => {
  const f = {
    'scripts/gate/policy.mjs': 'export {}',
    'scripts/other/policy.mjs': 'export {}',
    'scripts/other/ambiguousPolicy.mjs': 'export {}',
    'scripts/gate/ambiguousPolicy.mjs': 'export {}',
    'scripts/gate/uniquePolicy.mjs': 'export {}',
    'tests/zona/dubios.test.mts': 'assert(["policy.mjs", "README.md", "release.yml", "ambiguousPolicy.mjs"])',
    'tests/zona/explicit.test.mts': 'readFileSync("../../scripts/gate/policy.mjs")',
    'tests/zona/segmente.test.mts': 'readFileSync(path.resolve(root, "scripts", "gate", "policy.mjs"))',
    'tests/zona/cealalta.test.mts': 'readFileSync("scripts/other/policy.mjs")',
    'tests/zona/workflow.test.mts': 'readFileSync(".github/workflows/release.yml")',
    'tests/zona/nume-distinctiv.test.mts': 'readFileSync("uniquePolicy.mjs")',
  }
  const cai = ['README.md', 'docs/README.md', '.github/workflows/release.yml']
  const ce = ['scripts/gate/policy.mjs', '.github/workflows/release.yml', 'README.md',
    'scripts/gate/ambiguousPolicy.mjs', 'scripts/gate/uniquePolicy.mjs']
  assert.deepEqual([...alege(f, ce, { cai }).teste.keys()].sort(), [
    'tests/zona/explicit.test.mts', 'tests/zona/nume-distinctiv.test.mts',
    'tests/zona/segmente.test.mts', 'tests/zona/workflow.test.mts',
  ])
})

test('mutarea în catalog păstrează rețetele echivalente și verifică doar comenzile schimbate', () => {
  const intrare = 'tests/shared/doar-schimbarea.test.mjs'
  const catalog = 'scripts/testing/verification-suites.json'
  const helper = 'scripts/testing/verification-suites.mjs'
  const f = { ...fisiere, [intrare]: 'export {}', [helper]: 'export {}',
    'tests/zona/catalog.test.mts': 'import "../../scripts/testing/verification-suites.mjs"' }
  const inainte = { name: 'exemplu', scripts: { test: 'node --test tests/alta/neatins.test.mts' } }
  const actual = { name: 'exemplu', scripts: {} }
  const d = { profiles: { unit: ['--test'] }, suites: {
    test: { profile: 'unit', args: ['tests/alta/neatins.test.mts'] },
    sortare: { profile: 'unit', args: ['tests/zona/prin-import.test.mts'] },
  } }
  const pachet = { inainte: JSON.stringify(inainte), actual: JSON.stringify(actual), catalogActual: JSON.stringify(d) }
  assert.deepEqual([...alege(f, ['package.json', catalog], { pachet }).teste.keys()].sort(), [
    intrare, 'tests/zona/catalog.test.mts', 'tests/zona/prin-import.test.mts',
  ])
})

test('cererile de import se citesc din toate formele', () => {
  const text = 'import a from "./a"\nimport type { T } from \'@/lib/t\'\nexport type U = { x: 1 }\nimport { v } from "./v"\nexport * from "./r"\nconst m = await import("./d.ts")\nimport "./efect"\nconst c = require("./c")'
  assert.deepEqual(cereri(text).sort(), ['./a', './c', './d.ts', './efect', './r', './v'])
})

test('comentariile și tipurile nu creează dependențe și se văd fixturile relative', () => {
  const text = [
    '// import "./not-a-dependency.ts"',
    'import { type T } from "./types.ts"',
    'export { type T } from "./types.ts"',
    'import { type Parsed, run } from "./helper.ts"',
    'const url = new URL("./actual.fixture.json", import.meta.url)',
  ].join('\n')
  assert.deepEqual(cereri(text), ['./helper.ts', './actual.fixture.json'])
})

test('listele lungi se împart fără pierderi și păstrează ordinea testelor', () => {
  const cai = ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs']
  assert.deepEqual(loturiTeste(cai, 72), [cai.slice(0, 2), cai.slice(2)])
  assert.deepEqual(loturiTeste([]), [])
})

test('un export explicit al pachetului păstrează traseul către testul consumatorului', () => {
  const fisierePachet = {
    'lib/zona/implementare.ts': 'export const regula = 1',
    'lib/zona/index.ts': 'export { regula } from "./implementare.ts"',
    'lib/consumator.ts': 'import { regula } from "aplicatie/diagnostic"; export { regula }',
    'tests/zona/consumator.test.mts': 'import { regula } from "../../lib/consumator.ts"',
    'tests/zona/extern.test.mts': 'import { regula } from "pachet-extern/diagnostic"',
  }
  const actual = JSON.stringify({ name: 'aplicatie', exports: { './diagnostic': './lib/zona/index.ts' } })
  const rezultat = alege(fisierePachet, ['lib/zona/implementare.ts'], { pachet: { actual } })
  assert.deepEqual([...rezultat.teste.keys()], ['tests/zona/consumator.test.mts'])
})
