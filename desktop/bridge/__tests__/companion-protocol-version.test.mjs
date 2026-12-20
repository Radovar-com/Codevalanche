import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  COMPANION_BRIDGE_PROTOCOL_VERSION,
  buildCompanionNativeApprovalBody,
  buildCompanionRunCancelBody,
} from "../policy.mjs"

/**
 * The bridge builders ALLOW-LIST fields: each constructs a fresh upstream body
 * from the keys it knows, so an unknown field can never reach the desktop.
 *
 * That trimming is silent, and silence is a problem across a version gap: a
 * newer phone sending `{approvalId, scope, expiresAt}` has `expiresAt` dropped,
 * so the phone believes it granted a BOUNDED approval while the desktop grants
 * an unbounded one, with nothing saying the two disagreed.
 *
 * The fix is to negotiate the VERSION, not to enumerate the fields. I tried
 * enumerating first and it was wrong: trimming is a load-bearing security
 * property here, not an oversight. `companion-native-approval` deliberately
 * smuggles `grant: "batch"` and `decision: "deny"` in the body and asserts they
 * are IGNORED, because the path parameter is authoritative — that is what stops
 * a phone escalating its own approval. Refusing unknown keys would fight that
 * design and hand an attacker a probe oracle for which fields exist.
 *
 * So: a phone that changes the shape of its messages must say so, and a desktop
 * that cannot read that shape refuses the whole message by name.
 */

test("the bridge states a protocol version", () => {
  const contract = JSON.parse(readFileSync(
    new URL("../companionProtocol.contract.json", import.meta.url),
    "utf8",
  ))
  assert.equal(typeof COMPANION_BRIDGE_PROTOCOL_VERSION, "number")
  assert.ok(COMPANION_BRIDGE_PROTOCOL_VERSION >= 1)
  assert.equal(
    COMPANION_BRIDGE_PROTOCOL_VERSION,
    contract.companionBridgeProtocolVersion,
    "the runtime must consume the cross-repository protocol contract",
  )
})

test("a body claiming its own grant is still IGNORED, not obeyed", () => {
  // Unchanged by this commit and re-pinned here because the version check sits
  // directly in front of it: the path decides, the body never does.
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "fs.write", grant: "batch", decision: "deny" },
    { decision: "allow-once" },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.body, { approvalId: "appr_1", scope: "fs.write", grant: "auto" })
})

test("a known-good approval still passes, unchanged", () => {
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "fs.write" },
    { decision: "allow-once" },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(result.body, { approvalId: "appr_1", scope: "fs.write", grant: "auto" })
})

test("an approval may declare the protocol version it was written against", () => {
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "fs.write", protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION },
    { decision: "allow-once" },
  )
  assert.equal(result.ok, true)
  // The version is a negotiation field, not payload: it must NOT be forwarded
  // upstream, or the desktop route would reject it as an unknown field itself.
  assert.deepEqual(result.body, { approvalId: "appr_1", scope: "fs.write", grant: "auto" })
})

test("a FUTURE protocol version is refused rather than best-effort accepted", () => {
  // A newer phone must not have its message half-understood. Refusing names the
  // real problem; guessing produces an approval nobody authored.
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "fs.write", protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION + 1 },
    { decision: "allow-once" },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /protocol_version_unsupported/)
})

test("an approval with NO version still works — today's phone is not broken", () => {
  // Backward compatibility is the whole reason the field is optional. Shipping a
  // required version would brick every already-installed companion.
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "terminal.exec" },
    { decision: "deny" },
  )
  assert.equal(result.ok, true)
  assert.equal(result.body.grant, "deny")
})

test("the deny path is held to the same version rule as allow", () => {
  // A tempting asymmetry to skip, since denying is safe. But a deny from a
  // protocol this desktop cannot read might not mean what it appears to.
  const result = buildCompanionNativeApprovalBody(
    { approvalId: "appr_1", scope: "network", protocolVersion: 99 },
    { decision: "deny" },
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /protocol_version_unsupported/)
})

test("cancel keeps trimming, like everything else on this boundary", () => {
  // Pinned so the trimming design reads as a decision rather than an accident.
  const result = buildCompanionRunCancelBody({ autoCancelIfSafe: true, somethingNew: 1 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.body, { autoCancelIfSafe: true })
})
