// 1.1.69.9 re-probe 9a (Maintainer, 17 Nov 2026): the level the Coordinator's window
// sends starts at full (15 Nov default), never at a level picked in another chat
// or project. Since 8 Dec 2026 the Coordinator and its agents have no chip
// (tests/components/coordinator-no-level-chip-mounted.test.mts); this stays so
// that nothing in that window reads or writes the other chats' preferences.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const hook = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatNativePermissionState.ts", import.meta.url), "utf8")

test("a Coordinator with no level of its own starts at its harness's full level", () => {
  // The hook imports the app's aliases, so its table is read as text.
  const table = hook.slice(hook.indexOf("const COORDINATOR_FULL"), hook.indexOf("}", hook.indexOf("const COORDINATOR_FULL")) + 1)
  assert.match(table, /"claude-code": "bypassPermissions"/)
  assert.match(table, /codex: ":danger-full-access"/)
  assert.match(table, /zcode: "yolo"/)
  assert.match(table, /"gemini-cli": "yolo"/)
  assert.doesNotMatch(table, /opencode|deepseek/, "a harness the app sets no level for keeps its own default")
})

test("the Coordinator's window neither reads nor writes the workspace and app preferences", () => {
  assert.match(hook, /stored: ports\.coordinator \? coordinatorFullPreference\(selectedHarnessId\)/)
  assert.match(hook, /appStored: ports\.coordinator \? null/)
  assert.match(hook, /if \(!ports\.coordinator\) writeStoredWorkspaceNativePermissionPreference/)
  assert.match(hook, /if \(!ports\.coordinator\) writeStoredAppNativePermissionPreference/)
  const container = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatModelAccess.ts", import.meta.url), "utf8")
  assert.match(container, /coordinator: Boolean\(coordinatorSurface\)/)
})

// 8 Dec 2026: with no chip, a lower level kept by the Coordinator's conversation could never be changed again,
// and in a project with no folder the app runs the level as sent. So the Coordinator's own chat does not read it.
test("the Coordinator's own chat does not read a level its conversation kept from the old chip", () => {
  assert.equal(hook.split("conversationModeId: ports.coordinatorOwn ? null : input.conversation?.permissionMode ?? null").length - 1, 2)
  assert.doesNotMatch(hook, /conversationModeId: input\.conversation\?\.permissionMode/)
  const container = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatModelAccess.ts", import.meta.url), "utf8")
  assert.match(container, /coordinatorOwn: !!coordinatorSurface && coordinatorSurface\.conversationId === input\.conversationId/)
})
