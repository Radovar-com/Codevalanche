import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { readCodevalancheGitBranchReadModel } from "../../lib/codevalanche/workspace/git/gitStatusWorktrees.ts"

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe" })
}

function makeRepository() {
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-worktree-ops-"))
  git(root, "init", "--initial-branch=main")
  git(root, "config", "user.email", "test@example.com")
  git(root, "config", "user.name", "Codevalanche Test")
  writeFileSync(path.join(root, "README.md"), "seed\n")
  git(root, "add", "README.md")
  git(root, "commit", "-m", "seed")
  return root
}

test("the branch model follows a real checkout and leaves uncommitted changes alone", async () => {
  const root = makeRepository()
  const checkout = path.join(root, ".creator-worktrees", "topic")
  try {
    git(root, "worktree", "add", "-b", "topic", checkout, "main")
    writeFileSync(path.join(checkout, "README.md"), "edited\n")
    const model = await readCodevalancheGitBranchReadModel({ repositoryPath: root })
    const branch = model.branches.find(entry => entry.shortName === "topic")
    assert.ok(branch?.checkedOutInWorktree)
    assert.equal(path.resolve(branch.checkedOutInWorktree), checkout)
    assert.equal(model.worktrees.length, 2)
    assert.equal(readFileSync(path.join(checkout, "README.md"), "utf8"), "edited\n")
    assert.equal(readFileSync(path.join(root, "README.md"), "utf8"), "seed\n")
    git(checkout, "restore", "--", "README.md")
    git(root, "worktree", "remove", checkout)
    const after = await readCodevalancheGitBranchReadModel({ repositoryPath: root })
    assert.equal(after.worktrees.length, 1)
    assert.equal(after.branches.find(entry => entry.shortName === "topic")?.checkedOutInWorktree, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
