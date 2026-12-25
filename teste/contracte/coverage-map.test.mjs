import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
// A skipped case written as data for the check, not a skipped test here: split so the
// repository's skipped-test count (scripts/disciplina/protectii-oprite.json) stays exact.
const SKIP = 'test' + '.skip('

const generator = new URL('../genereaza-acoperire.mjs', import.meta.url)
const load = async () => {
  assert.ok(existsSync(generator), 'Generatorul trebuie să existe.')
  return import(generator.href)
}

test('routes pair UI references with native declarations and normalize aliases and parameters', async () => {
  const { findRoutes } = await load()
  const ui = [['client.ts', [
    '// fetch("/api/codevalanche-desktop/commented")',
    'fetch(`/api/creator-desktop/runs/${encodeURIComponent(id)}/events?limit=1`)',
    'fetch("/api/codevalanche-desktop/ui-only")',
    'fetch("/api/codevalanche/workspaces/" + encodeURIComponent(id) + "/projects?" + query)',
  ].join('\n')]]
  const native = [
    ['routes.rs', 'route!("runs/[id]/events", "runs", "GET");\n"/api/codevalanche-desktop/rust-only"\n"/api/codevalanche-desktop/commented"'],
    ['projects.rs', '"/api/codevalanche/workspaces/[workspaceId]/projects"'],
  ]
  assert.deepEqual(findRoutes(ui, native).map(row => [row.id, row.sources.map(s => s.line)]), [
    ['/api/codevalanche-desktop/runs/:param/events', [2, 1]],
    ['/api/codevalanche/workspaces/:param/projects', [4, 1]],
  ])
})

test('counts only the named executable case containing its assertion and subject', async () => {
  const { caseLine } = await load()
  const mapped = { test: 'chosen', witness: 'assert.equal(response.ok, true)', exercise: 'await invokeRoute(' }
  const active = "test('chosen', async () => {\n const response = await invokeRoute()\n assert.equal(response.ok, true)\n})"
  assert.equal(caseLine(active, mapped), 1)
  assert.equal(caseLine(active.replace('test(', SKIP), mapped), null)
  assert.equal(caseLine(active.replace('async ()', '{ skip: true }, async ()'), mapped), null)
  assert.equal(caseLine(active.replace(' const response', ` ${SKIP}condition)\n const response`), mapped), null)
  assert.equal(caseLine(active.replace('test(', 'test.only('), mapped), null)
  assert.equal(caseLine(active.replace(' await invokeRoute()', ' mockResponse'), mapped), null)
  assert.equal(caseLine(active.replace(' assert.equal', ' // assert.equal'), mapped), null)
  const mention = "import { invokeRoute } from './api.mjs'\ntest('chosen', () => {\n // assert.equal(response.ok, true)\n})"
  assert.equal(caseLine(mention + '\n' + active.replace('chosen', 'other'), mapped), null)
})

test('Rust ignored tests and similarly named helpers provide no evidence', async () => {
  const { caseLine } = await load()
  const mapped = { test: 'checks_result', witness: 'assert_eq!(result.ok, true)', exercise: 'engine.run(' }
  const body = 'fn checks_result() {\n let result = engine.run();\n assert_eq!(result.ok, true);\n}'
  assert.equal(caseLine('#[test]\n' + body, mapped, 'rs'), 2)
  assert.equal(caseLine('#[test]\n#[ignore = "needs hardware"]\n' + body, mapped, 'rs'), null)
  assert.equal(caseLine('#[test]\n#[cfg_attr(windows, ignore)]\n' + body, mapped, 'rs'), null)
  assert.equal(caseLine(body, mapped, 'rs'), null)
})

test('explicit skipped and pending playlist results do not contribute to a category', async () => {
  const { renderReport } = await load()
  const groups = [{
    key: 'screens', title: 'Ecrane',
    rows: [
      { id: 'A', sources: [], evidence: [{ playlistId: 'T001', path: 'teste/specs/T001.spec.ts', line: 1, scope: 'a' }] },
      { id: 'B', sources: [], evidence: [{ playlistId: 'T002', path: 'teste/specs/T002.spec.ts', line: 2, scope: 'b' }] },
      { id: 'C', sources: [], evidence: [{ playlistId: 'T003', path: 'teste/specs/T003.spec.ts', line: 3, scope: 'c' }] },
    ],
  }]
  const report = renderReport(groups, new Map([['T001', 'skipped'], ['T002', 'passed'], ['T003', 'awaiting-data']]))
  assert.match(report, /\| Ecrane \| 1\/3 \| 33,3% \|/)
  assert.match(report, /\| A \| — \| 🔴 T001/)
  assert.match(report, /\| C \| — \| 🔴 T003/)
  assert.match(report, /\| B \| — \| 🟢/)
})
