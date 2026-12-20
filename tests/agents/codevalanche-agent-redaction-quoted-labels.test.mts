import '../_helpers/codevalancheTestSandboxIsolate.mts'
import '../_helpers/declareTestRuntime.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { redactSecretLikePlainText, redactSecretLikeJsonLines } from '../../lib/agent/codevalancheSecretLikeRedaction.ts'
import { createCodevalancheAgentRunOwner, createInMemoryCodevalancheAgentEventStore } from '../../lib/agent/codevalancheAgentRunOwner.ts'
import { validateCodevalancheAgentEventLog } from '../../lib/agent/codevalancheAgentPlatformKernel.ts'
import { foldCodevalancheAgentRunSteps, redactCodevalancheAgentRunStepText } from '../../lib/agent/codevalancheAgentRunSteps.ts'
import { projectCodevalancheHarnessSemanticEvent } from '../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts'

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

test('R08 P14/P15: real owner journals and folds completed command labels without breaking quote boundaries', async () => {
  const escaped = 'bash -lc "export DB_PASSWORD=\\"syntheticCanaryValue\\""'
  for (const command of [...EMPTY_SEARCHES, escaped]) {
    let ids = 0
    const line = JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: 'codex', raw: {
      type: 'item/completed', item: { id: 'quote_fixture', type: 'commandExecution', command, status: 'completed', aggregatedOutput: 'done\n', exitCode: 0 },
    } }))
    const owner = createCodevalancheAgentRunOwner({
      store: createInMemoryCodevalancheAgentEventStore(), newId: (prefix) => `${prefix}_${++ids}`,
      now: () => '2026-10-02T15:30:00.000Z',
      providers: { 'external-agent': {
        id: 'external-agent', transport: 'in_process',
        async execute() { throw new Error('expected streaming execution') },
        async executeStreaming(_request, emit) {
          emit.stdout(`${line}\n`)
          emit.evidence({ kind: 'stream_json', content: line })
          return { ok: true, output: { assistantMessage: 'Done.' } }
        },
      } },
    })
    owner.startRun({ actor: { id: 'local-user', kind: 'local_user' }, workspace: { id: 'quote_fixture', rootRef: 'local:C:/r08-quote-fixture' },
      permissionSnapshot: [{ scope: 'fs.read', grant: 'auto', boundary: 'run' }] })
    owner.requestTool({ capabilityId: 'external_agent.run', providerId: 'external-agent', toolCallId: 'external_quote',
      toolInput: { workspaceRoot: 'C:/r08-quote-fixture', prompt: 'Inspect fixture', selectedModelId: 'codex:gpt-5.6-sol' } })
    await owner.runNextActions()
    const events = owner.events()
    assert.equal(validateCodevalancheAgentEventLog(events).ok, true)
    for (const kind of ['tool.stdout', 'evidence.added']) {
      const event = events.find((event) => event.kind === kind)
      assert.ok(event, `${kind} was journaled`)
      const payload = event.payload as { chunk?: string; content?: string }
      const serialized = payload.chunk ?? payload.content!
      const parsed = JSON.parse(serialized)
      assert.equal(parsed.raw.item.command, command === escaped ? escaped.replace('syntheticCanaryValue', '[REDACTED]') : command)
      assert.equal(parsed.raw.item.status, 'completed')
      assert.equal(parsed.raw.item.exitCode, 0)
    }
    const rows = foldCodevalancheAgentRunSteps(events, { workspaceRoot: 'C:/r08-quote-fixture' }).steps
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.status, 'done')
    if (command !== escaped) assert.equal(rows[0]!.label, command)
  }
})
