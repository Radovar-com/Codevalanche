import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"

const text = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n")
const json = (file: string) => JSON.parse(text(file))
const VENDOR = "desktop/native/rust/browser-cdp/vendor/playwright-injected"

test("the app's browser tool and the test browser come from one Playwright version", () => {
  const { version } = json("node_modules/playwright-core/package.json")
  assert.equal(json("package.json").devDependencies["@playwright/test"], version)
  assert.equal(json(`${VENDOR}/launch-defaults.json`).packageVersion, version)
  const pin = json("desktop/native/rust/browser-runtime/src/pinned-browser.json")
  assert.equal(pin.sourceVersion, version)
  for (const browser of pin.browsers) {
    const source = json("node_modules/playwright-core/browsers.json").browsers.find((entry: { name: string }) => entry.name === browser.name)
    assert.deepEqual([browser.revision, browser.browserVersion], [source.revision, source.browserVersion])
  }
  // After an upgrade: node tests/adapters/fn5-browser-cdp-vendor.mjs
  const digest = createHash("sha256").update(text(`${VENDOR}/injected-script.js`)).digest("hex")
  assert.match(text(`${VENDOR}/UPSTREAM.md`), new RegExp(`playwright-core ${version.replaceAll(".", "\\.")}[^]*SHA-256: ${digest}`, "u"))
})
