import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { commitWorkspaceGitSnapshot } from "../../lib/codevalanche/workspace/workspaceGit.ts"
import {
  isCodevalancheWorkspaceClientReadablePath,
  isCodevalancheWorkspaceResourceId,
} from "../../lib/codevalanche/workspace/workspacePathPolicyShared.ts"

const NAMES = ["app/[...slug]/page.tsx", "app/[[...path]]/route.ts", "notes..old.md", "..hidden/a.txt"]
const CLIMBS = [
  "..", "../x", "a/../b", "a\\..\\b", "..\\x", "a/..", "./../x", "a/.. /b", "a/...", "a/... /b", "%2e%2e/x", "a/%2E%2E/b",
]

test("two dots inside a name are only a name", () => {
  for (const name of NAMES) assert.equal(isCodevalancheWorkspaceClientReadablePath(name), true, name)
})

test("every spelling of the folder above stays refused", () => {
  for (const name of CLIMBS) assert.equal(isCodevalancheWorkspaceClientReadablePath(name), false, name)
  assert.equal(isCodevalancheWorkspaceResourceId("project-1"), true)
  assert.equal(isCodevalancheWorkspaceResourceId("a..b"), false)
})

test("the app's own commit takes a file in a catch-all route too", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-dots-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
  try {
    git("init", "-q")
    for (const name of ["app/[...slug]/page.tsx", "plain.txt"]) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
      writeFileSync(path.join(root, name), "text\n")
    }
    await commitWorkspaceGitSnapshot({
      workspaceRoot: root, message: "Save", gitManagement: "codevalanche",
      paths: ["app/[...slug]/page.tsx", "plain.txt", "../outside.txt"],
    })
    assert.deepEqual(git("ls-files").trim().split("\n"), ["app/[...slug]/page.tsx", "plain.txt"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
