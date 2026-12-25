import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioApprovalRule } from "../../app/studio/_components/codevalancheStudioApprovalRuleLabel.ts"

const words = "Accept file edits for this session"
const say = (rule: string) => describeCodevalancheStudioApprovalRule(rule, words)

// The lines `claude_permission_offer` (native_controls.rs) writes for Claude Code's
// "add this folder" answer and for a rule cut at 200 characters.
test("a folder the session answer opens is shown by its own name", () => {
  assert.equal(say("C:\\Program Files (x86)\\My_App (2024)"), "C:\\Program Files (x86)\\My_App (2024)")
  assert.equal(say("D:\\Poze (2024)"), "D:\\Poze (2024)")
  assert.equal(say("/home/ana/my_shared_folder"), "/home/ana/my_shared_folder")
  assert.equal(say("remove /home/ana/my_folder"), "remove /home/ana/my_folder")
})

test("a rule cut short keeps the command's own letters", () => {
  assert.equal(say("Bash(cp my_file.txt a_b/a_b/…"), "Bash(cp my_file.txt a_b/a_b/…")
})

test("tool rules read as before", () => {
  assert.equal(say("mode acceptEdits"), words)
  assert.equal(say("Bash(npm run dev)"), "npm run dev")
  assert.equal(say("Edit(/src/my_file (1).ts)"), "/src/my_file (1).ts")
  assert.equal(say("mcp__codevalanche_permission__preview_start"), "preview start")
  assert.equal(say("WebFetch"), "WebFetch")
})
