import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_TEST_REPO_ROOT } from "./_helpers/codevalancheChromiumComponentBundle.mts"
import { resolveBrowserFixturePackage } from "./_helpers/astra135BrowserPackageResolution.mts"

test("a Chromium bundle reads each resolved file once, then reads it again for a new build", async t => {
  const reads = t.mock.method(fs, "readFile")
  const input = {
    entry: 'require("left"); require("right")',
    stubsBySpec: {
      left: 'require("@/lib/ui/dialog-styles"); require("react")',
      right: 'require("./lib/ui/dialog-styles.ts"); require("react")',
    },
  }
  const styles = path.join(CODEVALANCHE_TEST_REPO_ROOT, "lib/ui/dialog-styles.ts")
  const react = resolveBrowserFixturePackage("react", path.join(CODEVALANCHE_TEST_REPO_ROOT, "package.json"))
  const counts = () => [styles, react].map(file => reads.mock.calls.filter(call => call.arguments[0] === file).length)

  const first = await buildCodevalancheChromiumBundle(input)
  assert.deepEqual(counts(), [1, 1])
  assert.equal(await buildCodevalancheChromiumBundle(input), first)
  assert.deepEqual(counts(), [2, 2])
})
