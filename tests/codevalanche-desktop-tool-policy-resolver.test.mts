import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheStudioPreviewStartApproval,
  resolveCodevalancheStudioPreviewStartApproval,
} from "../lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"

test("browser-preview helper accepts only an exact one-time technical approval", () => {
  const noGrant = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
  })
  const once = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
    approval: buildCodevalancheStudioPreviewStartApproval({
      workspaceId: "workspace-a",
    }),
  })
  const wrongWorkspace = resolveCodevalancheStudioPreviewStartApproval({
    workspaceId: "workspace-a",
    approval: buildCodevalancheStudioPreviewStartApproval({
      workspaceId: "workspace-b",
    }),
  })

  assert.equal(noGrant.status, "approval_required")
  assert.equal(once.status, "allow")
  assert.equal(wrongWorkspace.status, "approval_required")
})
