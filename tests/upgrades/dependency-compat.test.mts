import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod, symlink } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const require = createRequire(import.meta.url)
test("asar is callable through the rehearsal's CommonJS boundary and preserves archive contents", async () => {
  const asar = require("@electron/asar") as typeof import("@electron/asar")
  const root = await mkdtemp(path.join(os.tmpdir(), "creator-asar-test-"))
  try {
    const input = path.join(root, "input"), output = path.join(root, "output"), archive = path.join(root, "app.asar")
    await mkdir(path.join(input, "nested"), { recursive: true })
    await writeFile(path.join(input, ".config"), "hidden")
    await writeFile(path.join(input, "nested", "run.sh"), "#!/bin/sh\necho ok\n")
    await chmod(path.join(input, "nested", "run.sh"), 0o755)
    if (process.platform !== "win32") await symlink("nested/run.sh", path.join(input, "run-link"))
    await asar.createPackage(input, archive)
    assert.equal(asar.extractFile(archive, ".config").toString(), "hidden")
    // Windows has no POSIX execute bit: chmod there only toggles read-only, so asar records none.
    if (process.platform !== "win32") assert.equal(asar.statFile(archive, "nested/run.sh").executable, true)
    asar.extractAll(archive, output)
    assert.equal(await readFile(path.join(output, "nested", "run.sh"), "utf8"), "#!/bin/sh\necho ok\n")
    if (process.platform !== "win32") assert.equal(await readFile(path.join(output, "run-link"), "utf8"), "#!/bin/sh\necho ok\n")
  } finally { await rm(root, { recursive: true, force: true }) }
})
