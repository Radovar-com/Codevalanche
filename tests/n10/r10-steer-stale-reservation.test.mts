// 1.1.70.4 Astra #5: a Steer reservation no live send settled (the app stopped
// between sending and recording) is reconciled, not left "sending" for ever.
import assert from "node:assert/strict"
import { test } from "node:test"
import { agentChatSteerRowAutoResend, agentChatSteerRowNeedsReconcile, STEER_STALE_RESERVATION_MS } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"

test("n10_r10_05 an old reservation is reconciled, a fresh one and an unresolved one are not", () => {
  const at = Date.parse("2026-11-18T10:00:00.000Z")
  const reserved = { outcome: "reserved" as const, reservedAt: "2026-11-18T10:00:00.000Z" }
  assert.equal(agentChatSteerRowNeedsReconcile(reserved, at + 5_000), false, "a send in progress is left alone")
  assert.equal(agentChatSteerRowNeedsReconcile(reserved, at + STEER_STALE_RESERVATION_MS), true, "a reservation nobody settled is reconciled")
  assert.equal(agentChatSteerRowNeedsReconcile({ ...reserved, outcome: "unknown" }, at), true)
  assert.equal(agentChatSteerRowNeedsReconcile({ ...reserved, outcome: "unresolved" }, at + 10 * STEER_STALE_RESERVATION_MS), false, "the person decides")
})

// 1.1.73.10 (Maintainer, 23 Nov 2026): a delivery nobody can confirm checks itself
// once (the authority looks it up by id, then sends it once if it is missing);
// a resend left unknown again is the person's, so the words never go twice.
test("n10_r10_06 an unconfirmed first delivery checks itself once; a resend never resends", () => {
  assert.equal(agentChatSteerRowAutoResend({ outcome: "unresolved", deliveryId: "dlv_1" }), true)
  assert.equal(agentChatSteerRowAutoResend({ outcome: "unresolved", deliveryId: "dlv_1.r1" }), false)
  assert.equal(agentChatSteerRowAutoResend({ outcome: "unknown", deliveryId: "dlv_1" }), false, "unknown is reconciled, not resent")
  assert.equal(agentChatSteerRowAutoResend({ outcome: "reserved", deliveryId: "dlv_1" }), false)
})
