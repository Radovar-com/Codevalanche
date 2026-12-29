/**
 * Changes on a computer with no Git. The panel used to offer "Initialize Git",
 * which failed and said "Try again", a loop with no exit.
 *
 * This is the screen's half: which state it shows for the engine's refusal.
 * That the engine refuses with this code, and creates nothing, is held by
 * desktop/native/rust/codevalanche-projects/tests/git_not_installed.rs.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { resolveCodevalancheStudioGitChangesPanelState } from "../../app/studio/_components/codevalancheStudioGitChangesModel.ts"

test("with no Git on this computer, Changes says Git is missing instead of offering Initialize Git", () => {
  assert.equal(
    resolveCodevalancheStudioGitChangesPanelState({ loading: false, hasSnapshot: false, error: { code: "git_not_installed" } }),
    "git_missing",
  )
})
