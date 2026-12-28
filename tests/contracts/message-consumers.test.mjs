import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { messageOperations } from "../../scripts/contracts/message-operations.mjs"
import { linkMessageConsumers } from "../../scripts/contracts/message-consumer-links.mjs"
import { main } from "../../scripts/contracts/operation-inventory.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const operations = messageOperations(read).operations
const inventory = main(["--require-actions"])
const link = (readSource = read, ops = operations, report = inventory) => linkMessageConsumers(report, ops, readSource)

test("native projections keep screen calls, isolated clients and host-only paths separate", () => {
  const { screen, limited, outside } = link()
  assert.equal(Object.keys(screen).length, 18)
  assert.deepEqual(Object.keys(limited).sort(), ["chatAttachments.read", "runs.execute.stream", "runs.input"])
  assert.deepEqual(outside.sort(), ["chatAttachments.upload", "promptQueue.tick", "runs.request"])
  assert.equal(new Set(Object.values({ ...screen, ...limited }).map(item => item.test)).size, 21)
  assert.equal(inventory.summary.completeProvenByInventory, 0)
})

test("consumer evidence cannot be reused after a route moves or its policy is removed", () => {
  for (const patch of [{ method: "DELETE" }, { path: operations["runs.execute"].path }, { policy: null }]) {
    const changed = { ...operations, "runs.start": { ...operations["runs.start"], ...patch } }
    assert.throws(() => link(read, changed), /native operation|policy/u)
  }
  assert.throws(() => link(read, { ...operations, duplicate: operations["runs.start"] }), /ledger/u)
  const id = "GET /api/codevalanche-desktop/agent/live/stream"
  const row = inventory.operations.find(item => item.id === id)
  assert.ok(row)
  assert.throws(() => link(read, operations, { ...inventory, operations: inventory.operations.concat(row) }), /native operation/u)
})

test("a comment, second function or unrelated import cannot stand in for the actual route", () => {
  const route = 'agentMessageRoutes["runs.start"].path'
  for (const update of [
    source => source.replace(route, '"" /*' + route + '*/'),
    source => source.replace(route, '""') + '\nfunction unrelated() { return ' + route + ' }\n',
    source => source.replace('from "../generated/contracts/agent-message/index.ts"', 'from "./former-client.ts"'),
  ]) {
    assert.throws(() => link(file => file.endsWith("AgentStudioClient.ts") ? update(read(file)) : read(file)),
      /Missing consumer|Missing client route/u)
  }
  assert.throws(() => link(file => file.endsWith("agentChatWatchedRunWiring.ts")
    ? read(file).replace("return restoreCodevalancheAgentStudioRunSince(", "return other(") : read(file)), /Missing consumer/u)
})
