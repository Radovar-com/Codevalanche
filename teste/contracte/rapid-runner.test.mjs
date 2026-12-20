import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { runRapid } from '../run-rapid.mjs'

const repo = path.resolve(import.meta.dirname, '../..')

function fixture({ testidScript, execute = () => 0 } = {}) {
  let time = 0
  const calls = [], messages = []
  return {
    calls, messages,
    run: () => runRapid({
      testidScript,
      now: () => time,
      log: message => messages.push(message),
      runStage: async (step, options) => {
        calls.push({ ...step, ...options })
        return execute(step, elapsed => { time += elapsed })
      },
    }),
  }
}

test('Rapid selects existing JS contracts, mounted components and one native library', async () => {
  const { run, calls, messages } = fixture()
  assert.equal(await run(), 0)
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage', 'quarantine', 'ui-migration', 'contracts', 'mounted', 'rust'])
  for (const { command, args, cwd } of calls) {
    assert.equal(cwd, command === 'cargo' ? path.join(repo, 'desktop', 'native', 'rust') : repo)
    assert.ok(command === process.execPath || command === 'cargo')
    for (const file of args.filter(arg => /\.(?:test\.m[jt]s|toml)$/u.test(arg))) {
      assert.ok(existsSync(path.resolve(cwd, file)), file)
    }
    assert.ok(!args.some(arg => /^(?:build|install)$|\.exe$|^teste[\\/]specs[\\/]/iu.test(arg)))
  }
  assert.deepEqual(calls[0].args, [path.join(repo, 'teste', 'verifica-testid.mjs')])
  assert.deepEqual(calls[1].args, ['teste/garda-acoperire.mjs', 'HEAD^', 'HEAD'])
  assert.deepEqual(calls[2].args, ['teste/lib/carantina.mjs'])
  assert.deepEqual(calls[3].args, ['teste/vizual/raport-migrare.mjs', '--garda'])
  assert.ok(calls[4].args.includes('teste/contracte/routes.test.mjs'))
  for (const file of ['teste/lib/unelte-coordonator.test.mjs', 'teste/lib/adevar-verdict.test.mts', 'teste/vizual/relatii.test.mjs']) {
    assert.ok(calls[4].args.includes(file), file)
  }
  for (const surface of ['decision', 'chat', 'activity']) {
    const file = `teste/vizual/relatii/${surface}-mounted.test.mts`
    assert.ok(calls[5].args.includes(file), file)
  }
  assert.deepEqual(calls[6].args, [
    'test', '--offline', '--locked', '--manifest-path', 'Cargo.toml',
    '-p', 'codevalanche-desktop-route-domains', '--lib',
    '--target-dir', path.resolve(repo, process.env.CARGO_TARGET_DIR || '.cache/playlist-rapid/cargo'),
  ])
  assert.ok(messages.some(message => message.includes('PASS') && message.includes('data-testid')))
})

test('the external testid gate is delegated to Node; its failure is kept and the suites still run', async () => {
  const { run, calls } = fixture({ testidScript: 'teste/check-testids.mjs', execute: step => step.id === 'testid' ? 7 : 0 })
  assert.equal(await run(), 7)
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage', 'quarantine', 'ui-migration', 'contracts', 'mounted', 'rust'])
  assert.equal(calls[0].command, process.execPath)
  assert.deepEqual(calls[0].args, [path.join(repo, 'teste', 'check-testids.mjs')])
})

test('a coverage refusal stops before running test suites', async () => {
  const { run, calls } = fixture({ execute: step => step.id === 'coverage' ? 1 : 0 })
  assert.equal(await run(), 1)
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage'])
})

test('all stages share a budget below five minutes and late success cannot pass', async () => {
  const { run, calls, messages } = fixture({
    execute(step, advance) {
      if (step.id === 'contracts') advance(150_000)
      if (step.id === 'mounted') advance(151_000)
      return 0
    },
  })
  assert.equal(await run(), 124)
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage', 'quarantine', 'ui-migration', 'contracts', 'mounted'])
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs < 300_000)
  assert.equal(calls[5].timeoutMs, calls[4].timeoutMs - 150_000)
  assert.ok(messages.some(message => message.includes('TIMEOUT')))
})

test('a failed mounted suite preserves its failure and Cargo still runs', async () => {
  const { run, calls, messages } = fixture({ execute: step => step.id === 'mounted' ? 9 : 0 })
  assert.equal(await run(), 9)
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage', 'quarantine', 'ui-migration', 'contracts', 'mounted', 'rust'])
  assert.ok(messages.some(message => message.includes('PICAT') && message.includes('Componente montate')))
})

test('a red migration guard no longer hides the suites after it (24 Nov 2026)', async () => {
  const { run, calls, messages } = fixture({ execute: step => step.id === 'ui-migration' ? 1 : step.id === 'contracts' ? 3 : 0 })
  assert.equal(await run(), 1, 'the first failure keeps its exit code')
  assert.deepEqual(calls.map(call => call.id), ['testid', 'coverage', 'quarantine', 'ui-migration', 'contracts', 'mounted', 'rust'])
  const verdict = messages.find(message => message.includes('PICAT'))
  assert.ok(verdict?.includes('Garda migrării') && verdict.includes('Contracte JS'), verdict)
  assert.ok(messages.some(message => message.includes('PASS') && message.includes('Componente montate')))
})
