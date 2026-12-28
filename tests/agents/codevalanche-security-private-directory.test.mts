import assert from "node:assert/strict"
import test, { after } from "node:test"
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { ensureCodevalancheDesktopPrivateDirectory } from "../_helpers/codevalancheDesktopPrivateDirectory.ts"

// The shared parent must not outlive the file: an empty .audit-tmp at the root reds the sandbox pin. rmdir only removes it when empty.
after(async () => { await rmdir(path.resolve(process.cwd(), ".audit-tmp")).catch(() => {}) })

async function fixture(): Promise<string> {
  const base = path.resolve(process.cwd(), ".audit-tmp")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(path.join(base, "cv-private-directory-"))
  assert.ok(path.resolve(root).startsWith(base + path.sep))
  return root
}

test("private directory protection supports Windows paths beyond 260 characters", { skip: process.platform !== "win32" }, async () => {
  const root = await fixture()
  try {
    const directory = path.join(root, ...Array.from({ length: 6 }, (_, i) => `segment-${i}-${"x".repeat(35)}`))
    assert.ok(directory.length > 260)
    await mkdir(directory, { recursive: true })
    const protectedPath = await ensureCodevalancheDesktopPrivateDirectory(directory)
    const file = path.join(protectedPath, "private.json")
    await writeFile(file, "synthetic-only", { mode: 0o600 })
    assert.equal(await readFile(file, "utf8"), "synthetic-only")
  } finally { await rm(root, { recursive: true, force: true }) }
})
