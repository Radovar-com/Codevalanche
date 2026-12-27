import assert from "node:assert/strict"
import test from "node:test"
import { sanitizeCodevalancheAgentClaimWaiverGrant } from "../../lib/agent/codevalancheAgentClaimWaiver.ts"

test("R08 D1 control: visible legacy text reducers retain ordinary JSON numbers and identities", () => {
  const text = '{ "id":"false-id", "count":401, "ok":true, "text":"PORT=3000" }'
  const grant = { claimId: "false-claim", reason: text, actor: { id: "false-actor", kind: "local_user" as const }, createdAt: "2026-10-03T07:00:00Z" }
  assert.deepEqual(sanitizeCodevalancheAgentClaimWaiverGrant(grant), grant)
})

test("R08 D1: real claim waiver sanitizer keeps names and grant identity with no policy changes", () => {
  const grant = { claimId: "false-claim", reason: "PASSWORD=r08-false-value; ordinary detail", actor: { id: "false-actor", kind: "local_user" as const }, createdAt: "2026-10-03T07:00:00Z" }
  const actual = sanitizeCodevalancheAgentClaimWaiverGrant(grant)
  assert.equal(actual.reason, "PASSWORD=[REDACTED]; ordinary detail")
  assert.equal(actual.claimId, grant.claimId)
  assert.deepEqual(actual.actor, grant.actor)
  assert.equal(actual.createdAt, grant.createdAt)
  assert.equal(grant.reason.includes("r08-false-value"), true)
})
