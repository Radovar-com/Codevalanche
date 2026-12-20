/**
 * Lane B4 (R3-14, 25 Sep 2026) — Changes on a computer with no Git.
 *
 * Measured by the R3 audit: with no `git` on PATH the sterile runner's refusal
 * was swallowed by `inspectWorkspaceGitRepository`, so the folder read as "not
 * a Git repository yet". The panel offered "Initialize Git", which failed and
 * said "…Try again.", which failed again — a loop with no exit.
 *
 * This file runs in its own process (node:test isolates files) and empties PATH
 * BEFORE the first Git call, because the sterile runtime resolves `git` once per
 * process. Real temporary folders only; nothing reaches the repository.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

let emptyPath: string | null = null

test.after(async () => {
  if (emptyPath) await rm(emptyPath, { recursive: true, force: true })
})

test("with no Git on this computer, Changes says Git is missing instead of offering Initialize Git", async () => {
  // Emptied BEFORE the first Git call: the sterile runtime resolves `git` once per
  // process, and the modules are imported after it so nothing resolves it earlier.
  emptyPath = await mkdtemp(path.join(os.tmpdir(), "codevalanche-no-git-path-"))
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase() === "PATH") delete process.env[name]
  }
  process.env.PATH = emptyPath

  const {
    CodevalancheWorkspaceGitError,
    initializeWorkspaceGitRepo,
    inspectWorkspaceGitRepository,
    readWorkspaceGitStatus,
  } = await import("../../lib/codevalanche/workspace/workspaceGit.ts")
  const { resolveCodevalancheStudioGitChangesPanelState } = await import("../../app/studio/_components/codevalancheStudioGitChangesModel.ts")
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-no-git-project-"))
  try {
    await writeFile(path.join(root, "index.html"), "<h1>hi</h1>\n", "utf8")

    const inspected = await inspectWorkspaceGitRepository(root)
    assert.deepEqual(inspected, { initialized: false, headSha: null, repositoryRoot: null, gitMissing: true })

    const refusal = await readWorkspaceGitStatus({ workspaceRoot: root }).then(() => null, (error: unknown) => error)
    assert.ok(refusal instanceof CodevalancheWorkspaceGitError)
    assert.equal(refusal.code, "git_not_installed", "not \"repository_not_initialized\": that is what offered the loop")
    assert.equal(
      resolveCodevalancheStudioGitChangesPanelState({ loading: false, hasSnapshot: false, error: { code: refusal.code } }),
      "git_missing",
    )

    // And the one door that could still be reached says the same, rather than
    // a raw "codevalanche_git_trusted_executable_not_found".
    const initialize = await initializeWorkspaceGitRepo(root).then(() => null, (error: unknown) => error)
    assert.ok(initialize instanceof CodevalancheWorkspaceGitError)
    assert.equal(initialize.code, "git_not_installed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
