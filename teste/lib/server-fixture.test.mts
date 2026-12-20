import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID, createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import test from "node:test"
import { copyViteFixtureDependencies, loadServerFixture } from "./server-fixture.ts"

test("T031: frozen projects use the supported pinned Vite script and exact markers", async () => {
  for (const code of ["T006", "T007", "T031", "T033", "T040"]) {
    const fixture = await loadServerFixture(code)
    assert.equal("port" in fixture, false)
    assert.equal(fixture.marker, `PLAYLIST_SERVER_${code}`)
    assert.deepEqual(fixture, await loadServerFixture(code))
    assert.deepEqual(fixture.files.map(file => file.path), ["package.json", "index.html"])
    const manifest = JSON.parse(fixture.files[0].content)
    assert.equal(manifest.scripts.dev, "vite")
    assert.equal(manifest.type, "module")
    assert.deepEqual(manifest.devDependencies, { vite: "8.3.6" })
    assert.ok(fixture.files[1].content.includes(fixture.marker))
    assert.equal(manifest.scripts.predev, undefined)
    assert.equal(manifest.scripts.postdev, undefined)
  }
})

test("T031: undeclared test codes cannot choose fixture content", async () => {
  await assert.rejects(loadServerFixture("T999"))
  await assert.rejects(loadServerFixture("__proto__"))
  await assert.rejects(loadServerFixture("T006 & arbitrary-command"))
})

test("T031: the complete physical Vite cache copies byte-for-byte and runs without an install", async () => {
  const { profileRoot } = JSON.parse(await fs.readFile(new URL("../local-settings.json", import.meta.url), "utf8"))
  const workspace = path.join(profileRoot, "live", "projects", `vite-contract-${randomUUID()}`)
  const result = await copyViteFixtureDependencies(profileRoot, workspace)
  assert.equal(result.version, "8.3.6")
  assert.ok(result.fileCount > 0)
  const source = path.join(profileRoot, "fixture-cache", "vite", "node_modules")
  const destination = path.join(workspace, "node_modules")
  async function digests(root: string, relative = ""): Promise<string[]> {
    const rows: string[] = []
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name)
      if (entry.isDirectory()) rows.push(...await digests(root, name))
      else rows.push(`${name}:${createHash("sha256").update(await fs.readFile(path.join(root, name))).digest("hex")}`)
    }
    return rows.sort()
  }
  assert.deepEqual(await digests(destination), await digests(source))
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(destination, "vite", "bin", "vite.js"), "--version"], { cwd: workspace, windowsHide: true, timeout: 15_000 })
  assert.match(stdout, /vite\/8\.3\.6/u)
  await assert.rejects(copyViteFixtureDependencies(profileRoot, workspace))
  await assert.rejects(copyViteFixtureDependencies(profileRoot, path.join(profileRoot, "control", "outside-projects")))
})
