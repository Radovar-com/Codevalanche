import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioApprovalRule } from "../app/studio/_components/codevalancheStudioApprovalRuleLabel.ts"

// Sol, 1.1.17: the approval card showed "mode acceptEdits" and "mcp__codevalanche_permission__preview_start".
test("the rules a session answer keeps are said in words", () => {
  const words = "Accept file edits for this session"
  assert.equal(describeCodevalancheStudioApprovalRule("mode acceptEdits", words), words)
  assert.equal(describeCodevalancheStudioApprovalRule("mode bypassPermissions", words), null)
  assert.equal(describeCodevalancheStudioApprovalRule("mcp__codevalanche_permission__preview_start", words), "preview start")
  assert.equal(describeCodevalancheStudioApprovalRule("Bash(npm run dev)", words), "npm run dev")
  assert.equal(describeCodevalancheStudioApprovalRule("WebFetch", words), "WebFetch")
  assert.equal(describeCodevalancheStudioApprovalRule("  ", words), null)
})
