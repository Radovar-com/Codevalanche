import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod, symlink } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import stripJsonComments from "strip-json-comments"
import { zodResolver } from "@hookform/resolvers/zod"
import { z } from "zod"
import { CreateCodevalancheWorkspaceRequestSchema } from "../../lib/codevalanche/workspace/schemas/manifest.ts"

const require = createRequire(import.meta.url)
test("JSONC keeps comments inside strings, line positions, and rejects trailing commas by default", () => {
  const jsonc = '{\n// note\n"url":"https://example.test/*literal*/", /* block */ "enabled":true\n}'
  assert.deepEqual(JSON.parse(stripJsonComments(jsonc)), { url: "https://example.test/*literal*/", enabled: true })
  assert.equal(stripJsonComments(jsonc).split("\n").length, jsonc.split("\n").length)
  assert.throws(() => JSON.parse(stripJsonComments('{"a":1,}')))
})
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
test("resolver returns parsed workspace defaults and field errors for invalid input", async () => {
  const resolve = zodResolver(CreateCodevalancheWorkspaceRequestSchema)
  const options = { fields: {}, shouldUseNativeValidation: false } as const
  const valid = await resolve({ name: "Workspace" }, {}, options)
  assert.deepEqual(valid.values, { name: "Workspace", templateId: "general_code_project", brief: "", fidelityMode: "close" })
  assert.deepEqual(valid.errors, {})
  const invalid = await resolve({ name: "" }, {}, options)
  assert.deepEqual(invalid.values, {})
  assert.ok(invalid.errors.name?.message)
})
test("resolver preserves explicit messages, sync mode, raw input and transformed output", async () => {
  const schema = z.object({ value: z.string().min(1, "value_required").transform(value => value.length) })
  const options = { fields: {}, shouldUseNativeValidation: false } as const
  assert.deepEqual((await zodResolver(schema, undefined, { mode: "sync" })({ value: "abc" }, {}, options)).values, { value: 3 })
  assert.deepEqual((await zodResolver(schema, undefined, { raw: true })({ value: "abc" }, {}, options)).values, { value: "abc" })
  assert.equal((await zodResolver(schema)({ value: "" }, {}, options)).errors.value?.message, "value_required")
})
