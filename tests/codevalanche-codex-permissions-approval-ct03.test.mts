import "./_helpers/codevalancheTestSandboxIsolate.mts"

/**
 * Audit CT-03 (26 Sep 2026): Codex asking for more access (the network, a
 * folder outside the project) is answered with a grant, as the pinned codex
 * 0.156.1 reads it: `PermissionsRequestApprovalResponse` = `{ permissions,
 * scope }`, `permissions` required. It was answered like a command approval
 * (`{ decision }`), which does not parse, under a "Run command" card with no
 * command, so Allow never granted anything.
 *
 * The fake app-server sends the request as the pinned build does and records
 * the client's answer.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { buildCodexPermissionsApprovalResponse, describeCodexPermissionsRequest } from "../lib/desktop/codexCliPermissionsApproval.ts"

test("the grant never widens the request, and an empty request shows no invented access", () => {
  assert.deepEqual(buildCodexPermissionsApprovalResponse({ network: null, fileSystem: { read: ["C:\\a"], write: null } }, "allow_once"), {
    permissions: { fileSystem: { read: ["C:\\a"], write: null } },
    scope: "turn",
  })
  assert.equal(describeCodexPermissionsRequest({ network: { enabled: false }, fileSystem: null }), undefined)
})
