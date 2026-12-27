import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerHooks } from "node:module"
import { promptQueueOperations, renderPromptQueueClient } from "../../scripts/contracts/render-prompt-queue.mjs"

const src = "desktop/native/rust/codevalanche-agent-runtime/src/"
const read = file => readFileSync(file, "utf8").replaceAll("\r", "")
const changed = (path, from, to) => {
  const name = src + path
  const alternate = read(name).replace(from, to)
  assert.notEqual(alternate, read(name))
  return file => file === name ? alternate : read(file)
}

test("both queue declarations are typed without adding policy fields to the public wire", () => {
  const ops = promptQueueOperations(read)
  const wire = JSON.parse(read(src + "http/message_contract.json")).operations
  for (const kind of ["read", "intent"]) {
    const key = "promptQueue." + kind
    const { policy, ...op } = ops[key]
    assert.deepEqual(op, wire[key])
    assert.equal(policy.deadlines.clientAttempt.unit, "ms")
    assert.ok(Object.keys(policy.limits).length)
    assert.throws(() => promptQueueOperations(file => file.endsWith(key + ".json") ? "{}" : read(file)), /Invalid native reply projection/u)
  }
  assert.equal(ops["promptQueue.read"].policy.limits.firstReceipt.value, 1)
  assert.equal(ops["promptQueue.intent"].policy.response.properties.snapshot.type, "object")
  assert.equal(renderPromptQueueClient(ops), read("lib/agent/codevalanchePromptQueueClient.generated.ts"))
})

test("the queue reader and both fresh and replayed replies stay bound to the native owners", () => {
  for (const [file, from, to] of [
    ["workspace/queue.rs", "(1..=head).contains(sequence)", "(2..=head).contains(sequence)"],
    ["workspace/queue.rs", 'applied_reply(&snapshot(&doc),applied.get("disposition")).1', 'Value::Null'],
    ["workspace/queue.rs", 'applied_reply(&snapshot(&next),disposition.as_ref()).1', 'Value::Null'],
    ["workspace/http.rs", 'queue::read_observed_with_enqueue_receipt(', 'queue::read_other('],
    ["workspace/http.rs", 'validate_intent(body)?', 'other(body)?'],
    ["workspace/http.rs", 'queue::apply(', 'queue::other('],
    ["workspace/http.rs", 'NativeResponse::json(queue_intent::SUCCESS, applied)', 'NativeResponse::json(202, applied)'],
    ["workspace/http.rs", 'queue_intent::refused(e.status, &e.message)', 'other()'],
  ]) {
    assert.throws(() => promptQueueOperations(changed(file, from, to)), /Detached prompt queue transport/u, file + " " + from)
  }
})

test("the pending queue and full-batch import use one Rust capacity and keep their distinct boundary checks", () => {
  for (const [file, from, to] of [
    ["workspace/http.rs", "rows.len()>prompt_queue::LEGACY_ROWS", "rows.len()>prompt_queue::ID"],
    ["workspace/queue.rs", "LEGACY_ROWS as PENDING_ROWS", "ID as PENDING_ROWS"],
    ["workspace/queue.rs", "count()>=PENDING_ROWS", "count()>PENDING_ROWS"],
    ["workspace/queue.rs", "source.len()>PENDING_ROWS", "source.len()>=PENDING_ROWS"],
    ["http/runs/prompt_queue/intent.rs", '"value": LEGACY_ROWS', '"value": ID'],
  ]) {
    assert.throws(() => promptQueueOperations(changed(file, from, to)), /Detached prompt queue capacity/u, file + " " + from)
  }
})

const operations = "app/studio/_components/containers/agentChatQueuedPromptOperations.ts"
const model = "app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts"
const client = "lib/agent/codevalanchePromptQueueClient.generated.ts"
const url = file => new URL("../../" + file, import.meta.url).href
let instance = 0

// Only these three modules get fresh identities for a mutation. Keep the real
// composer, generated intent validator and route; no request leaves the test.
async function exerciseCapacity(limit, projection, bindings = read(operations)) {
  const sources = new Map([[url(client), projection], [url(operations), bindings], [url(model), read(model)]])
  const suffix = "?queue-capacity=" + ++instance
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context)
      return sources.has(result.url) ? { ...result, url: result.url + suffix } : result
    },
    load(location, context, next) {
      const source = location.endsWith(suffix) && sources.get(location.slice(0, -suffix.length))
      return source ? { format: "module-typescript", source, shortCircuit: true } : next(location, context)
    },
  })
  try {
    const { describeStudioComposerFollowUpQueue: describe, enqueueStudioComposerFollowUp: add } = await import(url(model))
    const { postPromptQueueIntent, promptQueuePolicy } = await import(url(client))
    assert.equal(promptQueuePolicy.intent.limits.legacyRows.value, limit, "stale generated capacity")
    const row = i => ({ id: "p" + i, body: "ciornă " + i })
    const before = Array.from({ length: limit - 1 }, (_, i) => row(i))
    assert.equal(describe(before).remaining, 1, "stale composer capacity")
    const accepted = add(before, row(limit - 1))
    assert.equal(accepted.status, "queued")
    assert.equal(describe(accepted.queue).isFull, true)
    assert.deepEqual(add(accepted.queue, row(limit)), { status: "refused", reason: "queue-full", queue: accepted.queue })
    const sent = []
    const submit = rows => postPromptQueueIntent("ws", {
      kind: "import_legacy", rows, conversationId: "chat", expectedGeneration: "pqg_a",
      expectedSequence: 0, idempotencyKey: "import-test",
    }, async (_url, init) => {
      sent.push(JSON.parse(init.body).rows.length)
      return Response.json({ ok: true, snapshot: {} })
    }, response => response.json())
    assert.equal((await submit(accepted.queue))?.ok, true)
    assert.equal(await submit([...accepted.queue, row(limit)]), null)
    assert.deepEqual(sent, [limit])
  } finally {
    hooks.deregister()
  }
}

test("a native capacity change reaches the composer and import while a TS-only copy fails even at today's value", async () => {
  const ops = promptQueueOperations(read)
  const current = ops["promptQueue.intent"].policy.limits.legacyRows.value
  const projection = renderPromptQueueClient(ops)
  assert.equal(projection, read(client))
  await exerciseCapacity(current, projection)
  const next = current === 3 ? 4 : 3
  const altered = structuredClone(ops)
  altered["promptQueue.intent"].policy.limits.legacyRows.value = next
  const regenerated = renderPromptQueueClient(altered)
  await exerciseCapacity(next, regenerated)
  await assert.rejects(exerciseCapacity(next, projection), /stale generated capacity/u)
  const copied = read(operations).replace("promptQueuePolicy.intent.limits.legacyRows.value", String(current))
  assert.notEqual(copied, read(operations))
  await assert.rejects(exerciseCapacity(next, regenerated, copied), /stale composer capacity/u)
})
