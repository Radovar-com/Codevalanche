import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES,
  createCodevalancheExternalImageProxy,
} from "../../lib/desktop/codevalancheDesktopExternalImageProxy.ts"

const base = "85555d4523852401c9be79dd2462b67ef07b1ab8"
const root = new URL("../../", import.meta.url)
const files = [
  "lib/desktop/codevalancheDesktopExternalImageProxy.ts",
  "app/api/codevalanche-desktop/image-proxy/route.ts",
  "app/studio/_components/codevalancheStudioAssistantMarkdownImage.ts",
]

// SHA-256 of these exact files at `base`, recorded with the measurement. They hold
// even in a clone that never fetched `base` (it is not on origin).
const pinned = JSON.parse(readFileSync(new URL("audit/ASTRA-130/image-proxy-performance.json", root), "utf8")).sources as Record<string, string>
for (const backend of ["node", "rust"]) {
  test(`retained image group: ${backend} selection preserves the one cache and full 8 MiB image limit`, async () => {
    const previous = process.env.CODEVALANCHE_DESKTOP_API_BACKEND
    process.env.CODEVALANCHE_DESKTOP_API_BACKEND = backend
    try {
      let calls = 0
      const body = new Uint8Array(CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES)
      body.set([137, 80, 78, 71, 13, 10, 26, 10])
      const proxy = createCodevalancheExternalImageProxy({ client: { async fetch() { calls++; return new Response(body) } } })
      const first = await proxy.fetchImage("https://images.example.org/full.png")
      assert.ok(first.ok && !first.cached)
      assert.equal(first.bytes.byteLength, 8 * 1024 * 1024)
      const cached = await proxy.fetchImage("http://images.example.org/full.png#again")
      assert.ok(cached.ok && cached.cached)
      assert.equal(cached.bytes, first.bytes, "cache hits reuse bytes without an IPC copy")
      assert.equal(calls, 1)
      const tooLarge = createCodevalancheExternalImageProxy({ client: { async fetch() { return new Response(new Uint8Array(body.byteLength + 1)) } } })
      assert.deepEqual(await tooLarge.fetchImage("https://images.example.org/too-large.png"), { ok: false, status: 413, code: "too_large" })
    } finally {
      if (previous === undefined) delete process.env.CODEVALANCHE_DESKTOP_API_BACKEND
      else process.env.CODEVALANCHE_DESKTOP_API_BACKEND = previous
    }
  })
}
