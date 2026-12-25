import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { buildCompanionNativeApprovalBody } from "../policy.mjs"

// The route tests next door use a stub Codevalanche that answers {ok:true} to
// anything, so they prove the bridge sends SOMETHING — not that the desktop
// can read it. That gap is exactly how a 404 gets quietly replaced by a 400.
//
// The real door is app/api/codevalanche-desktop/agent/runs/[runId]/approve. It
// parses with `parseCodevalancheDesktopNativeApprovalDecisionInput` and answers
// 400 `native_approval_input_invalid` unless the body carries `approvalId`, a
// `scope` from a closed set, and a `grant`.
//
// The scope is not decoration. `resolveCodevalancheDesktopNativeApproval` refuses
// unless `request.scope === input.scope`, so the scope is half of the
// approval's identity — the half that stops a decision for one prompt
// settling a different one.

/** Mirrors lib/desktop/codevalancheDesktopNativeApprovalBridge.ts. Pinned below. */
const DESKTOP_APPROVAL_SCOPES = ["fs.write", "remote.execute", "terminal.exec", "network", "plugin.execute"]

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

/** The desktop's own admission rule, applied to a body the bridge rebuilt. */
function desktopWouldAccept(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  const { approvalId, scope, grant } = body
  if (typeof approvalId !== "string" || !approvalId || approvalId.length > 512) return false
  if (approvalId !== approvalId.trim() || CONTROL_CHARACTERS.test(approvalId)) return false
  if (!DESKTOP_APPROVAL_SCOPES.includes(scope)) return false
  return grant === "auto" || grant === "batch" || grant === "deny"
}

test("the rebuilt body is one the REAL approve door accepts, not merely well-formed", () => {
  for (const decision of ["allow-once", "allow-always", "allow-session", "deny"]) {
    const rebuilt = buildCompanionNativeApprovalBody(
      { approvalId: "ap_native_1", scope: "terminal.exec" },
      { runId: "run_1", decision },
    )
    assert.equal(rebuilt.ok, true, `${decision} must rebuild`)
    assert.equal(
      desktopWouldAccept(rebuilt.body),
      true,
      `the desktop would answer 400 native_approval_input_invalid for ${JSON.stringify(rebuilt.body)}`,
    )
  }
})

test("the scope is carried through, because it is half of the approval's identity", () => {
  for (const scope of DESKTOP_APPROVAL_SCOPES) {
    const rebuilt = buildCompanionNativeApprovalBody(
      { approvalId: "ap_native_1", scope },
      { runId: "run_1", decision: "allow-once" },
    )
    assert.equal(rebuilt.ok, true)
    assert.equal(rebuilt.body.scope, scope, "the desktop refuses when request.scope !== input.scope")
  }
})

test("a scope outside the desktop's closed set is refused HERE, not at the desktop", () => {
  for (const scope of ["", "fs.read", "FS.WRITE", "terminal", null, undefined, 7, "mcp.call"]) {
    const rebuilt = buildCompanionNativeApprovalBody(
      { approvalId: "ap_native_1", scope },
      { runId: "run_1", decision: "allow-once" },
    )
    assert.equal(rebuilt.ok, false, `scope must be refused: ${String(scope)}`)
    assert.equal(rebuilt.reason, "approval_scope_invalid")
  }
})

test("a body's grant never counts: the session answer comes only from its own path word (#56)", () => {
  const rebuilt = buildCompanionNativeApprovalBody(
    { approvalId: "ap_native_1", scope: "terminal.exec", grant: "batch" },
    { runId: "run_1", decision: "allow-once" },
  )
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.body.grant, "auto")
  assert.deepEqual(Object.keys(rebuilt.body).sort(), ["approvalId", "grant", "scope"])
})

test("the bridge's scope vocabulary matches the desktop's, character for character", () => {
  // A contract-parity pin. If the desktop adds or renames a scope, this goes
  // red HERE rather than as a 400 on someone's phone.
  const source = readFileSync(
    new URL("../../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts", import.meta.url),
    "utf8",
  )
  assert.match(source, /!isApprovalScope\(scope\)/, "the desktop no longer checks the scope with the generated contract")
  // The desktop's closed set lives in the generated contract, in this one list.
  const contract = readFileSync(
    new URL("../../../lib/generated/contracts/agent-actions/index.ts", import.meta.url),
    "utf8",
  )
  const lists = [...contract.matchAll(/"approvalScopes": \[([^\]]*)\]/g)]
  assert.equal(lists.length, 1, "the contract names its approval scopes exactly once")
  const desktopScopes = [...lists[0][1].matchAll(/"([^"]+)"/g)].map((match) => match[1])
  assert.ok(desktopScopes.length > 0, "could not read the desktop's scope guard")
  assert.deepEqual(
    [...desktopScopes].sort(),
    [...DESKTOP_APPROVAL_SCOPES].sort(),
    "the desktop's approval scopes changed; update the bridge's closed set",
  )
})
