import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { projectReplies, projectedReplies, readNativeReply, replyFile } from "../../scripts/contracts/native-replies.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
const saved = Object.fromEntries(projectedReplies.map(id => [id, readNativeReply(read, id)]))
const native = structuredClone(saved)
native["runs.recoveryState"].path = native["runs.recoveryState"].path.replace("{runId}", "[runId]")

test("the native reply projection requires every owner and every typed response", () => {
  const values = projectReplies(native)
  assert.equal(values.size, projectedReplies.length)
  for (const id of projectedReplies) {
    assert.deepEqual(values.get(replyFile(id)), saved[id])
    const missing = structuredClone(native)
    delete missing[id]
    assert.throws(() => projectReplies(missing))
    const wrong = structuredClone(native)
    if (["runs.observe", "promptQueue.intent", "promptQueue.tick", "runs.list", "chatAttachments.read", "chatAttachments.upload"].includes(id)) delete wrong[id].policy.response
    else if (id === "live.stream" || id === "runs.execute.stream") delete wrong[id].sse
    else delete wrong[id].response
    assert.throws(() => projectReplies(wrong), /Invalid native reply projection/u)
  }
  assert.throws(() => projectReplies(saved), /Missing native recovery route/u)
})

test("reordering keys preserves native reply data and a changed deadline reaches projection", () => {
  const reverse = value => Array.isArray(value) ? value.map(reverse)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reverse(inner)]))
      : value
  const shuffled = reverse(native)
  assert.deepEqual(projectReplies(shuffled), projectReplies(native))
  const id = "runs.steer"
  shuffled[id].policy.deadlines.clientAttempt.value++
  assert.notDeepEqual(projectReplies(shuffled).get(replyFile(id)), saved[id])
})

test("live and execution streams require their own native events and cannot borrow observation replies", () => {
  for (const id of ["live.stream", "runs.execute.stream"]) {
    const operation = saved[id]
    assert.ok(operation)
    assert.equal(operation.response, undefined)
    assert.equal(Object.keys(operation.sse).length, id === "live.stream" ? 2 : 6)
    const reject = sse => assert.throws(() => readNativeReply(() => JSON.stringify({ ...operation, sse }), id),
      /Invalid native reply projection/u)
    for (const name of Object.keys(operation.sse)) {
      const missing = { ...operation.sse }
      delete missing[name]
      reject(missing)
      reject({ ...operation.sse, [name]: {} })
    }
    reject(saved["runs.observe"].sse)
    reject({ ...operation.sse, unexpected: {} })
  }
})
