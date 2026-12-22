import assert from "node:assert/strict"
import test from "node:test"
import { checkPublicRelease } from "../../scripts/release/public-release-check.mjs"

const VERSION = "2.3.4"

/** Four places at one version; `behind` replaces what a single address answers. */
function world(behind: Record<string, string> = {}) {
  const feed = (version: string) => JSON.stringify({
    version, feedSignature: { signature: "signed" }, installer: { url: "https://downloads.test/setup.exe", sizeBytes: 7 },
  })
  return async (url: string, init: { method?: string }) => {
    const key = ["package.json", "README.md", "update-feed", "codevalanche.com/", "amd64.deb", "setup.exe"].find(part => url.includes(part)) ?? "other"
    const answers: Record<string, string> = {
      "package.json": JSON.stringify({ version: VERSION }), "README.md": `x/releases/download/v${VERSION}/y`,
      "update-feed": feed(VERSION), "codevalanche.com/": `<a href="Codevalanche-Setup-${VERSION}.exe">`, ...behind,
    }
    if (answers[key] === "404") return new Response(null, { status: 404 })
    return init.method === "HEAD"
      ? new Response(null, { headers: { "content-length": answers[key] ?? "7" } })
      : new Response(answers[key] ?? "")
  }
}

test("a version is published only when source, downloads, site and update all show it", async () => {
  assert.equal((await checkPublicRelease(VERSION, world() as typeof fetch)).ok, true)
})

test("each place that is behind is named on its own", async () => {
  for (const [place, behind] of [
    ["source", { "package.json": '{"version":"2.3.3"}' }],
    ["source", { "README.md": "x/releases/download/v2.3.3/y" }],
    ["downloads", { "amd64.deb": "404" }],
    ["site", { "codevalanche.com/": '<a href="Codevalanche-Setup-2.3.3.exe">' }],
    ["update", { "setup.exe": "6" }],
    ["update", { "update-feed": '{"version":"2.3.3"}' }],
  ] as const) {
    const { ok, results } = await checkPublicRelease(VERSION, world(behind) as typeof fetch)
    assert.equal(ok, false)
    assert.deepEqual(results.filter(result => !result.ok).map(result => result.place), [place], JSON.stringify(behind))
  }
})
