import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { pasi, rezultatPas, verdict } from '../../scripts/disciplina/poarta.mjs'
import { disciplineReceiptProblem } from '../../scripts/release/discipline-receipt-gate.mjs'

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
const check = 'scripts/contracts/check-agent-actions.mjs'
const windows = 'scripts/build-codevalanche-desktop-tauri-windows.mjs'
const linux = 'scripts/build-codevalanche-desktop-tauri-linux.mjs'

function statements(file, name) {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  assert.equal(tree.parseDiagnostics.length, 0, file)
  if (!name) return tree.statements
  const declarations = tree.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.equal(declarations.length, 1, name)
  return declarations[0].body.statements
}

// Inspect direct statements so a comment, flag or conditional block cannot satisfy a gate.
function position(nodes, matches, label) {
  const found = nodes.filter(matches)
  assert.equal(found.length, 1, label)
  return nodes.indexOf(found[0])
}

function direct(nodes, source) {
  return position(nodes, node => ts.isExpressionStatement(node) && node.expression.getText() === source, source)
}

function starts(nodes, prefix) {
  return position(nodes, node => node.getText().startsWith(prefix), prefix)
}

test('the agent action check is required locally and in CI, including with no optional lists', () => {
  for (const local of [false, true]) {
    for (const listed of [false, true]) {
      const plan = pasi(() => listed, 'abc123', !local)
      const actions = plan.filter(step => step.id === 'agent-actions')
      assert.deepEqual(actions.map(step => step.argv), [['../contracts/check-agent-actions.mjs']])
      assert.ok(!actions[0].faraLista)
      assert.ok(plan.some(step => step.id === 'contracte-export-rust'))
      assert.ok(plan.some(step => step.id === 'status-rulare'))
      assert.ok(plan.some(step => step.id === 'clippy-agent-control'))
    }
  }
})

test('a green receipt predating agent action checks is insufficient', () => {
  const commit = 'a'.repeat(40)
  const steps = pasi(() => true).map(step => step.id)
  const receipt = {
    schema: 'codevalanche.disciplina-chitanta@1', commit, arboreCurat: true, ok: true,
    comparatCu: 'b'.repeat(40), pasi: steps.map(id => ({ id, iesire: 0 })),
  }
  assert.equal(disciplineReceiptProblem({ receipt, commit, steps }), null)
  receipt.pasi = receipt.pasi.filter(row => row.id !== 'agent-actions')
  assert.equal(disciplineReceiptProblem({ receipt, commit, steps }), 'discipline_steps_missing: agent-actions')
})

test('the discipline receipt keeps the reported mismatch or the failing exit code', () => {
  const step = pasi(() => true).find(row => row.id === 'agent-actions')
  const reason = 'OPRIT runs.question expected=3 actual=2'
  const mismatch = rezultatPas(step, 1, [reason, 'summary'])
  assert.deepEqual(mismatch.opriri, [reason])
  const missing = rezultatPas(step, 9, [])
  assert.deepEqual(missing.opriri, ['OPRIT agent-actions exit=9 diagnostics=0'])
  for (const row of [mismatch, missing]) {
    const outcome = verdict([row])
    assert.equal(outcome.ok, false)
    assert.deepEqual(outcome.rosii, ['agent-actions'])
  }
  assert.deepEqual(rezultatPas(step, 0, ['ok']).opriri, [])
})

test('every Windows profile checks contracts before preparing payloads and runs full checks before NSIS', () => {
  const nodes = statements(windows)
  const quick = direct(nodes, `runNode(["${check}"], bootstrapBaseBuildEnv)`)
  const full = direct(nodes, `runNode(["${check}", "--full"], bootstrapBaseBuildEnv)`)
  assert.ok(quick < starts(nodes, 'const tauriCli ='))
  assert.ok(quick < starts(nodes, 'await buildObservations.measureAsync("build:shell"'))
  assert.ok(starts(nodes, 'if (stopAfterUnpackedVerify)') < full)
  assert.ok(starts(nodes, 'if (previousApp)') < full)
  assert.ok(full < starts(nodes, 'await buildObservations.measureAsync("build:nsis"'))
  assert.ok(nodes.some(node => node.getText().includes('runTauri(["bundle", "--bundles", "nsis"')))
})

test('Linux checks even when reusing payloads, and the package function itself requires full checks', () => {
  const nodes = statements(linux)
  const quick = direct(nodes, `runNode(["${check}"])`)
  assert.ok(quick < starts(nodes, 'const tauriCli ='))
  assert.ok(quick < starts(nodes, 'if (!reuseStaged) {'))
  const deb = starts(nodes, 'const deb = buildCodevalancheDesktopDeb(')
  assert.ok(starts(nodes, 'if (argv.has("--stop-after-unpacked"))') < deb)
  assert.ok(starts(nodes, 'if (previousApp)') < deb)
  const pack = statements('scripts/codevalanche-desktop-deb.mjs', 'buildCodevalancheDesktopDeb')
  const full = direct(pack, 'runCodevalancheDebPackagingTool(process.execPath, [path.resolve(import.meta.dirname, "contracts/check-agent-actions.mjs"), "--full"])')
  assert.ok(full < starts(pack, 'const packageRoot ='))
  assert.ok(full < position(pack, node => ts.isTryStatement(node) && node.tryBlock.getText().includes('runCodevalancheDebPackagingTool("dpkg-deb"'), 'dpkg-deb'))
})

test('standalone Studio checks contracts before replacing any existing export', () => {
  const nodes = statements('scripts/astra129/build-static-studio.mjs', 'buildStaticStudio')
  const quick = direct(nodes, `await run(process.execPath, ['${check}'], { cwd: repositoryRoot })`)
  assert.ok(quick < direct(nodes, 'await preserveGenerated(staticExport)'))
  assert.ok(quick < starts(nodes, "await run(process.execPath, [path.join(repositoryRoot, 'node_modules/next/dist/bin/next')"))
})

test('the documented package commands use the gated scripts', () => {
  const { scripts } = JSON.parse(read('package.json'))
  assert.equal(scripts.disciplina, 'node scripts/disciplina/poarta.mjs')
  assert.equal(scripts['desktop:tauri:build:windows'], 'node ' + windows + ' --payload native')
  assert.ok(scripts['desktop:tauri:rehearsal:windows'].startsWith('node ' + windows + ' --rehearsal '))
  assert.equal(scripts['desktop:tauri:build:linux'], 'node ' + linux)
  assert.equal(scripts['build:desktop:windows'], 'npm run desktop:tauri:build:windows --')
})

test('consumer regressions and wire constants are checked even without full packaging', () => {
  const block = statements(check, 'main').find(ts.isTryStatement).tryBlock.statements
  const full = starts(block, 'if (full)')
  assert.ok(direct(block, 'node("scripts/contracts/generate-wire-constants.mjs", "--check")') < full)
  assert.ok(starts(block, 'summary.regressions = verifyCases(json("agent-action-regressions")') < full)
})
