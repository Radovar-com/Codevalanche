import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"
import { disposeAllKernelHosts } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { writeFileAtomic } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"
import { applyCodevalancheWorkspaceMutationWithRustKernel } from "../../lib/codevalanche/workspace/workspaceMutationEngine.ts"
import { assertCodevalancheWorkspaceWritablePath } from "../../lib/codevalanche/workspace/workspacePathPolicy.ts"
import { isCodevalancheWorkspaceAllowedEnvTemplatePath, isCodevalancheWorkspaceCredentialOrInternalPath, isCodevalancheWorkspaceInternalStatePath, isCodevalancheWorkspaceWritablePath, normalizeCodevalancheWorkspaceRelativePath } from "../../lib/codevalanche/workspace/workspacePathPolicyShared.ts"
import { prepareContainedWorkspaceWritePath, readRequiredWorkspaceFile, readTreeEntries, resolveWorkspaceFilePath } from "../../lib/codevalanche/workspace/workspaceStoreFileTree.ts"

after(disposeAllKernelHosts)

test("conservative credential classification never rewrites the file identity", () => {
  for (const name of ["  .env  ", "  .ENV  ", " .env", " .creator/state.json", " secrets/token.txt"]) {
    assert.equal(isCodevalancheWorkspaceCredentialOrInternalPath(name), true, name)
    assert.equal(normalizeCodevalancheWorkspaceRelativePath(name), name, "classification must not change the resolver's spelling")
  }
  assert.equal(isCodevalancheWorkspaceInternalStatePath(" .creator/state.json "), true)
  assert.equal(isCodevalancheWorkspaceAllowedEnvTemplatePath(" .env.example "), true)
  assert.equal(isCodevalancheWorkspaceCredentialOrInternalPath(" .env.example "), false)
  assert.equal(isCodevalancheWorkspaceCredentialOrInternalPath(" a.txt"), false)
  assert.equal(normalizeCodevalancheWorkspaceRelativePath(" a.txt"), " a.txt")
})
const names = [" a.txt", " nested/a.txt", "nested/ a.txt"]
async function fixture(run: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "creator-filename-identity-"))
  try {
    for (const relative of names) {
      for (const name of [relative, relative.split("/").map((part) => part.trim()).join("/")]) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
        await fs.writeFile(path.join(root, name), name === relative ? "selected" : "neighbor")
      }
    }
    await run(root)
  } finally {
    assert.equal(path.dirname(root), os.tmpdir())
    assert.ok(path.basename(root).startsWith("creator-filename-identity-"))
    await fs.rm(root, { recursive: true, force: true })
  }
}

test("tree-selected leading-space filenames preserve identity through policy and file reads", async () => fixture(async (root) => {
  const tree = JSON.stringify(await readTreeEntries(root, ""))
  for (const name of names) {
    assert.ok(tree.includes(name))
    assert.equal(normalizeCodevalancheWorkspaceRelativePath(name), name)
    assert.equal(assertCodevalancheWorkspaceWritablePath(name), name)
    assert.equal(await readRequiredWorkspaceFile(root, name), "selected")
  }
}))

test("contained native atomic writes do not redirect a leading-space filename to its neighbor", async () => fixture(async (root) => {
  for (const name of names) {
    const relativePath = assertCodevalancheWorkspaceWritablePath(name)
    const filePath = resolveWorkspaceFilePath(root, relativePath)
    const target = await prepareContainedWorkspaceWritePath({workspaceRoot: root, relativePath, expectedFilePath: filePath, createParentDirectory: false})
    await writeFileAtomic(target, "updated")
    assert.equal(await fs.readFile(path.join(root, name), "utf8"), "updated")
    const neighbor = name.split("/").map((part) => part.trim()).join("/")
    assert.equal(await fs.readFile(path.join(root, neighbor), "utf8"), "neighbor")
  }
}))

test("native mutation CAS retains exact leading-space paths and refuses a neighbor preimage", async () => fixture(async (root) => {
  const entries = names.map((name) => ({relativePath: assertCodevalancheWorkspaceWritablePath(name), previousContent: "selected", content: "mutated"}))
  await applyCodevalancheWorkspaceMutationWithRustKernel({workspaceRoot: root, batchId: randomUUID(), summary: "filename identity", entries})
  for (const name of names) {
    assert.equal(await fs.readFile(path.join(root, name), "utf8"), "mutated")
    const neighbor = name.split("/").map((part) => part.trim()).join("/")
    assert.equal(await fs.readFile(path.join(root, neighbor), "utf8"), "neighbor")
  }
  await assert.rejects(applyCodevalancheWorkspaceMutationWithRustKernel({workspaceRoot: root, batchId: randomUUID(), summary: "wrong preimage", entries: [{relativePath: " a.txt", previousContent: "neighbor", content: "must not land"}]}))
  assert.equal(await fs.readFile(path.join(root, " a.txt"), "utf8"), "mutated")
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "neighbor")
}))

test("unsafe or Windows-ambiguous names refuse rather than being trimmed into another file", async () => fixture(async (root) => {
  for (const name of ["", " ", "\u00a0", "../a.txt", "nested/../a.txt", "/a.txt", "\\\\server\\share\\a.txt", "C:/a.txt", "C:a.txt", "a.txt ", "a.txt.", "nested /a.txt", "nested./a.txt", "a\0.txt", "a\t.txt", "a\n.txt", "a\u007f.txt", "a\u0085.txt", "a:stream", "NUL.txt", "nested/CON", "a?.txt", "a*.txt", "a|b.txt", "a<b.txt", 'a"b.txt']) {
    assert.equal(isCodevalancheWorkspaceWritablePath(name), false, JSON.stringify(name))
    assert.throws(() => assertCodevalancheWorkspaceWritablePath(name), /outside|unsafe|empty/i, JSON.stringify(name))
    assert.throws(() => resolveWorkspaceFilePath(root, name), /outside|unsafe|empty/i, JSON.stringify(name))
  }
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "neighbor")
}))

test("leading-space junction paths remain refused by containment", async () => fixture(async (root) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "creator-filename-outside-"))
  try {
    await fs.writeFile(path.join(outside, "a.txt"), "outside")
    await fs.symlink(outside, path.join(root, " link"), process.platform === "win32" ? "junction" : "dir")
    assert.throws(() => resolveWorkspaceFilePath(root, " link/a.txt"), /symlink|junction/i)
    assert.equal(await fs.readFile(path.join(outside, "a.txt"), "utf8"), "outside")
  } finally {
    await fs.unlink(path.join(root, " link"))
    assert.equal(path.dirname(outside), os.tmpdir())
    await fs.rm(outside, { recursive: true, force: true })
  }
}))

