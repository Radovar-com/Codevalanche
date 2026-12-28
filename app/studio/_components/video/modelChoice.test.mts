import test from "node:test"
import assert from "node:assert/strict"
import { completedMixTurn } from "./modelChoice.ts"

const ask = { id:"message:desktop-run-user:r1", kind:"user", relatedId:"r1", body:"Review" }
const end = { id:"message:desktop-run-assistant:r1", kind:"agent", relatedId:"r1", status:"neutral", body:'{"reviews":[{"scene":2,"reason":"Water"}]}' }

test("native terminal rows without a verified legacy claim can supply a review draft", () => {
  for (const status of ["neutral", "warning"]) for (const body of [end.body, "2–4s · Effect · warm", '{"edits":[]}', '```json\n{"operations":[]}\n```']) {
    assert.deepEqual(completedMixTurn([ask, { ...end, status, body }]), { id:"r1", question:"Review", answer:body })
  }
})

test("draft response never accepts a wrong pairing, blocked, partial or ordinary message", () => {
  for (const patch of [{status:"blocked"}, {status:"running"}, {status:"cancelled"}, {id:"message:other"},
    {relatedId:"other"}, {body:"Advice"}, {body:'{"reviews":[],"tool":[]}'}, {body:'{"reviews":['}, {body:"2–4s · Effect · warm\n..."}]) {
    assert.equal(completedMixTurn([ask, { ...end, ...patch }]), undefined)
  }
  assert.equal(completedMixTurn([{...ask,id:"message:desktop-run-user:r2"}, end]), undefined)
  assert.equal(completedMixTurn([ask, end, {...ask,relatedId:"r2"}]), undefined)
})
