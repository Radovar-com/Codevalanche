/**
 * One Node version, everywhere it is pinned. An update that misses a workflow,
 * the cloud setup or the shell builds and tests on two different runtimes.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string) => readFileSync(path.join(root, file), "utf8")
const pin = read(".node-version").trim()
const manifest = JSON.parse(read("package.json"))
const lock = JSON.parse(read("package-lock.json"))

test("the Node pin carries the December 2026 security fixes", () => {
  const [major, minor] = pin.split(".").map(Number)
  assert.match(pin, /^\d+\.\d+\.\d+$/u)
  assert.ok(major > 24 || (major === 24 && minor >= 24), `Node ${pin} is older than 24.24.0`)
})

test("package.json, the lockfile, the shell and the cloud setup name the same Node and npm", () => {
  assert.equal(manifest.engines.node, pin)
  assert.deepEqual(lock.packages[""].engines, manifest.engines)
  assert.equal(manifest.packageManager, `npm@${manifest.engines.npm}`)
  assert.match(read("desktop/src-tauri/src/bootstrap.rs"), new RegExp(`REQUIRED_NODE_VERSION: &str = "v${pin.replaceAll(".", "\\.")}"`, "u"))
  const cloud = read("scripts/cloud/prepare.sh")
  assert.equal(/^NODE_VERSION=(.+)$/mu.exec(cloud)?.[1].trim(), pin)
  assert.equal(/^NPM_VERSION=(.+)$/mu.exec(cloud)?.[1].trim(), manifest.engines.npm)
})

test("every workflow that names an exact Node version names the pinned one", () => {
  let seen = 0
  for (const file of readdirSync(path.join(root, ".github/workflows"))) {
    // One CI step installs an older Node on purpose, to prove it is refused.
    const steps = read(`.github/workflows/${file}`).split(/^\s*- name:/mu).filter((step) => !step.includes("incompatible-runtime fixture"))
    for (const [, version] of steps.join("\n").matchAll(/node-version:\s*["']?(\d+\.\d+\.\d+)/gu)) {
      seen += 1
      assert.equal(version, pin, file)
    }
  }
  assert.ok(seen > 0, "no workflow pins a Node version")
})
