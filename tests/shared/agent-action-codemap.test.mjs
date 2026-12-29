import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { verificaLegaturi } from '../../scripts/architecture/codemap.mjs'

const client = 'lib/agent/codevalancheAgentProtocolClient.ts'
const shell = 'desktop/src-tauri/src/proxy/http_ingress/mod.rs'
const routes = 'lib/generated/contracts/agent-message/index.ts'
const actions = 'lib/generated/contracts/agent-actions/index.ts'
const files = [client, shell, routes, actions]
const source = new Map(files.map(file => [file, readFileSync(new URL('../../' + file, import.meta.url), 'utf8')]))
const edge = 'agentjs>shell'
const map = {
  modules: [
    { id: 'agentjs', layer: 'Logică TS', path: 'lib/agent' },
    { id: 'shell', layer: 'Rust shell', path: 'desktop/src-tauri/src' },
  ],
  edges: [{ from: 'agentjs', to: 'shell' }],
}

function check(changes = new Map(), tracked = files) {
  return verificaLegaturi(map, tracked, file => changes.get(file) ?? source.get(file))
}

function accepted(result) {
  assert.deepEqual(result.probleme, [])
  assert.deepEqual(result.dovezi.get(edge), files)
}

function refused(result) {
  assert.equal(result.dovezi.has(edge), false)
  assert.deepEqual(result.probleme, ['legătura agentjs>shell: lipsește referința în sensul desenat'])
}

test('the live Stop proof requires the client, generated action, route and native ingress', () => {
  accepted(check())
  for (const omitted of files) refused(check(new Map(), files.filter(file => file !== omitted)))
})

test('the live Stop proof follows renamed imports in both modules', () => {
  const aliased = source.get(client).replace('cancelRun,', 'cancelRun as stopAction,').replaceAll('cancelRun.', 'stopAction.')
  const projected = source.get(actions).replace('agentMessageRoutes,', 'agentMessageRoutes as routes,')
    .replaceAll('agentMessageRoutes[', 'routes[')
  assert.match(aliased, /stopAction\.prepare\(/u)
  assert.match(projected, /routes\[id\]/u)
  accepted(check(new Map([[client, aliased], [actions, projected]])))
})

const decoder = 'return read("runs.cancel", response, body => inspectCancelResponse(runId, body, response.ok === true))'
const inner = 'const receipt = inspectCancel(runId, body)'
const success = 'if (!receipt || httpOk) return receipt'
const effect = 'values.targetStartedAfterPress.some(code => receipt.error === code)) return null'

test('the Stop edge reaches the HTTP-aware decoder through the live response binding', () => {
  const original = source.get(actions).replaceAll('\r\n', '\n')
  const signature = 'async function readCancelRun(runId: string, response: ResponseLike)'
  for (const anchor of [signature, decoder, inner, success, effect]) assert.equal(original.split(anchor).length, 2, anchor)
  const renamed = original.replace(signature, 'async function readCancelRun(id: string, reply: ResponseLike)')
    .replace(decoder, 'return read("runs.cancel", reply, data => inspectCancelResponse(id, data, reply.ok === true))')
  accepted(check(new Map([[actions, renamed]])))
})

const cases = [
  [client, 'different imported action', 'answerQuestion, cancelRun,', 'answerQuestion, approveRun as cancelRun,'],
  [client, 'local shadow', 'const prepared = cancelRun.prepare', 'const cancelRun = other\n  const prepared = cancelRun.prepare'],
  [client, 'quoted prepare', 'cancelRun.prepare(input.runId, {', 'fake("cancelRun.prepare", {'],
  [client, 'foreign run', 'cancelRun.prepare(input.runId, {', 'cancelRun.prepare(other.runId, {'],
  [client, 'detached path', 'path: prepared.path,', 'path: other.path,'],
  [client, 'detached method', 'method: prepared.method,', 'method: other.method,'],
  [client, 'detached body', 'body: prepared.body,', 'body: other.body,'],
  [client, 'unrelated started request', 'heldAsks) : input.started', 'heldAsks) : other.started'],
  [client, 'unrelated pending request', '? input.pending', '? other.pending'],
  [client, 'inactive fetch loop', 'for (let attempt = 1; ; attempt += 1)', 'for (let attempt = 1; false; attempt += 1)'],
  [client, 'transport shadow', 'const pending = attempt === 1', 'const fetchImpl = other\n        const pending = attempt === 1'],
  [client, 'legacy direct route', 'fetchImpl(request.path, { ...request.init, signal })',
    'fetchImpl(agentMessageRoutes["runs.cancel"].path(request.runId), { ...request.init, signal })'],
  [client, 'foreign init', '...request.init, signal', '...other.init, signal'],
  [client, 'overridden method', '...request.init, signal', '...request.init, method: "GET", signal'],
  [client, 'detached response', 'await pending.catch(', 'await other.catch('],
  [client, 'fabricated response', 'await cancelRun.read(request.runId, response)', 'await cancelRun.read(request.runId, other)'],
  [client, 'wrong receipt run', 'cancelRun.read(request.runId, response)', 'cancelRun.read(other.runId, response)'],
  [client, 'discarded receipt', 'return result\n', 'return response\n'],
  [client, 'decoy read', 'const result = await cancelRun.read(request.runId, response)',
    'const decoy = () => cancelRun.read(request.runId, response)\n        const result = await other(response)'],
  [actions, 'wrong operation', '=> prepare("runs.cancel", runId, input)', '=> prepare("runs.approve", runId, input)'],
  [actions, 'detached route table', 'const route = agentMessageRoutes[id]', 'const route = other[id]'],
  [actions, 'hardcoded route', 'const route = agentMessageRoutes[id]', 'const route = agentMessageRoutes["runs.question"]'],
  [actions, 'divergent route method', 'path: route.path(runId), method: route.method', 'path: route.path(runId), method: other.method'],
  [actions, 'different serialized input', 'const body = JSON.stringify(input)', 'const body = JSON.stringify(other)'],
  [actions, 'wrong reader', 'read: readCancelRun,', 'read: readApproveRun,'],
  [actions, 'detached decoder', decoder, 'return read("runs.cancel", response, body => inspectCancelResponse(runId, other, response.ok === true))'],
  [actions, 'legacy direct decoder', decoder, 'return read("runs.cancel", response, body => inspectCancel(runId, body))'],
  [actions, 'wrong decoder run', decoder, 'return read("runs.cancel", response, body => inspectCancelResponse(other, body, response.ok === true))'],
  [actions, 'foreign response payload', decoder, 'return read("runs.cancel", other, body => inspectCancelResponse(runId, body, response.ok === true))'],
  [actions, 'foreign final status', decoder, decoder.replace('"runs.cancel"', '"runs.approve"')],
  [actions, 'unverified final status', '(response.ok && !finalStatus)', '(response.ok && false)'],
  [actions, 'foreign final status policy', 'operationContracts[id].policy.successStatus', 'operationContracts["runs.approve"].policy.successStatus'],
  [actions, 'foreign HTTP status', decoder, decoder.replace('response.ok', 'other.ok')],
  [actions, 'shadowed status', decoder, decoder.replace('body =>', '(body, response) =>')],
  [actions, 'wrapped payload', decoder, decoder.replace('body =>', '(...body) =>')],
  [actions, 'fabricated HTTP success', decoder, decoder.replace('response.ok === true', 'true')],
  [actions, 'unverified HTTP status', decoder, decoder.replace('response.ok === true', 'response.ok')],
  [actions, 'inverted HTTP status', decoder, decoder.replace('=== true', '!== true')],
  [actions, 'coerced HTTP status', decoder, decoder.replace('=== true', '== true')],
  [actions, 'different HTTP flag', decoder, decoder.replace('response.ok', 'response.accepted')],
  [actions, 'wrong HTTP decoder', decoder, decoder.replace('inspectCancelResponse', 'inspectDecision')],
  [actions, 'unreachable decoder', decoder, 'throw new Error()\n  ' + decoder],
  [actions, 'wrong inner run', inner, 'const receipt = inspectCancel(other, body)'],
  [actions, 'wrong inner payload', inner, 'const receipt = inspectCancel(runId, other)'],
  [actions, 'shadowed inner inspector', inner, 'const inspectCancel = other\n  ' + inner],
  [actions, 'decoy inner inspector', inner, 'const receipt = other(runId, body) // inspectCancel(runId, body)'],
  [actions, 'inverted HTTP guard', success, 'if (!receipt || !httpOk) return receipt'],
  [actions, 'foreign HTTP guard', success, 'if (!receipt || other) return receipt'],
  [actions, 'unconditional HTTP acceptance', success, 'return receipt'],
  [actions, 'fabricated successful receipt', success, 'if (!receipt || httpOk) return other'],
  [actions, 'wrong refusal policy', 'const values = operationContracts["runs.cancel"].policy.values',
    'const values = operationContracts["runs.approve"].policy.values'],
  [actions, 'success on HTTP failure', 'if (receipt.ok || receipt.state', 'if (false || receipt.state'],
  ...['state', 'queuePause', 'answerKept', 'stoppedRunId', 'successorKept'].map(key =>
    [actions, 'unverified HTTP effect ' + key, 'receipt.' + key + ' !== undefined ||', 'false ||']),
  [actions, 'ignored terminal prefix', 'receipt.error?.startsWith(prefix)) ||\n      values.targetStartedAfterPress',
    'other.error?.startsWith(prefix)) ||\n      values.targetStartedAfterPress'],
  [actions, 'ignored target refusal', effect, effect.replace('=== code', '=== other')],
  [actions, 'preserved HTTP effect', effect, effect.replace('return null', 'return receipt')],
  [actions, 'discarded HTTP refusal', effect + '\n  return receipt', effect + '\n  return other'],
  [actions, 'foreign JSON source', 'payload = await response.json()', 'payload = await other.json()'],
  [actions, 'unrelated decoded payload', 'const receipt = decode(payload)', 'const receipt = decode(other)'],
  [actions, 'fabricated JSON fallback', 'payload = null\n  }\n  const receipt = decode(payload)',
    'payload = other\n  }\n  const receipt = decode(payload)'],
  [actions, 'foreign operation status', decoder, decoder.replace('runs.cancel', 'runs.approve')],
  [actions, 'accepted wrong final status', '(response.ok && !finalStatus)', '(response.ok && finalStatus)'],
  [actions, 'fabricated final status', 'operationContracts[id].policy.successStatus', '200'],
  [actions, 'disabled common HTTP guard', 'receipt.ok && response.ok !== true', 'receipt.ok && false'],
  [actions, 'successful common fallback', 'ok: false, requestId: "unknown", error: "invalid_agent_protocol_response"',
    'ok: true, requestId: "unknown", error: "invalid_agent_protocol_response"'],
  [routes, 'wrong method', '"runs.cancel": { method: "POST"', '"runs.cancel": { method: "GET"'],
  [routes, 'overridden route', '"runs.cancel": { method: "POST"', '"runs.cancel": { method: "POST", method: "GET"'],
  [routes, 'wrong suffix', 'encodeURIComponent(runId) + "/cancel"', 'encodeURIComponent(runId) + "/other"'],
  [shell, 'disconnected ingress', 'matched.definition.path != AGENT_STOP', 'matched.definition.path != OTHER'],
]

for (const [file, label, before, after] of cases) {
  test('the Stop witness rejects ' + label, () => {
    const original = source.get(file).replaceAll('\r\n', '\n')
    assert.equal(original.split(before).length, 2, 'expected one live anchor in ' + file)
    refused(check(new Map([[file, original.replace(before, after)]])))
  })
}
