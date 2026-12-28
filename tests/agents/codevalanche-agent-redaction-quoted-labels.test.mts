import '../_helpers/codevalancheTestSandboxIsolate.mts'
import '../_helpers/declareTestRuntime.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { redactSecretLikePlainText, redactSecretLikeJsonLines } from '../../lib/agent/codevalancheSecretLikeRedaction.ts'
import { redactCodevalancheAgentRunStepText } from '../../lib/agent/codevalancheAgentRunSteps.ts'

const EMPTY_SEARCHES = ['findstr /n "password=" config.ini', 'grep -rn "API_KEY=" .env.example']

for (const policy of ['owner', 'provider', 'api'] as const) {
  test(`R08 P14: ${policy} keeps quoted searches for an empty assignment intact`, () => {
    for (const label of [...EMPTY_SEARCHES, "grep -rn 'TOKEN=' config.ini", 'grep "SECRET="']) {
      assert.equal(redactSecretLikePlainText(label, { policy }), label)
      const raw = JSON.stringify({ label })
      assert.equal(redactSecretLikeJsonLines(raw, { policy }), raw)
    }
  })
  test(`R08 P15: ${policy} hides an escaped quoted assignment value in a valid frame`, () => {
    for (const delimiter of ['\\"', "\\'"]) {
      for (const value of ['syntheticCanaryValue', 'syntheticCanaryValue with spaces']) {
        const label = `bash -lc "export DB_PASSWORD=${delimiter}${value}${delimiter}"`
        const expected = `bash -lc "export DB_PASSWORD=${delimiter}[REDACTED]${delimiter}"`
        assert.equal(redactSecretLikePlainText(label, { policy }), expected)
        const out = redactSecretLikeJsonLines(JSON.stringify({ label }), { policy })
        assert.equal(JSON.parse(out).label, expected)
        assert.equal(redactSecretLikeJsonLines(out, { policy }), out, 'redaction remains idempotent')
      }
    }
  })
  test(`R08 quote boundaries: ${policy} leaves text after an unmatched nonempty value intact`, () => {
    for (const delimiter of ['"', "'", '\\"', "\\'"]) {
      const label = `TOKEN=${delimiter}syntheticPartial unrelated`
      assert.equal(redactSecretLikePlainText(label, { policy }), `TOKEN=${delimiter}[REDACTED] unrelated`)
    }
    assert.equal(redactSecretLikePlainText('TOKEN=" leading space"; done', { policy }), 'TOKEN="[REDACTED]"; done')
  })
}

test('control: ordinary quoted and partial nonempty assignments still hide their values', () => {
  assert.equal(redactSecretLikePlainText('TOKEN="synthetic value"; done'), 'TOKEN="[REDACTED]"; done')
  assert.equal(redactSecretLikePlainText('TOKEN="syntheticPartial'), 'TOKEN="[REDACTED]')
})

test('R08 P14: step text keeps empty quoted searches while retaining its existing secret markers', () => {
  for (const [source, expected] of [
    ['API_TOKEN=syntheticCanaryValue npm run deploy', 'API_TOKEN=<redacted> npm run deploy'],
    ['API_KEY="syntheticCanaryValue"', 'API_KEY=<redacted>'],
    ['grep "API_KEY=syntheticCanaryValue" config.ini', 'grep "API_KEY=<redacted> config.ini'],
    ['grep "API_KEY=" config.ini && DB_PASSWORD=syntheticCanaryValue', 'grep "API_KEY=" config.ini && DB_PASSWORD=<redacted>'],
    ["grep 'TOKEN=' config.ini && SECRET=syntheticCanaryValue", "grep 'TOKEN=' config.ini && SECRET=[REDACTED]"],
    ['DB_PASSWORD="API_KEY="', 'DB_PASSWORD=<redacted>'],
    ["DB_PASSWORD=\"contains 'TOKEN=' syntheticCanaryValue\"", 'DB_PASSWORD=<redacted>'],
  ]) assert.equal(redactCodevalancheAgentRunStepText(source!), expected)
})
