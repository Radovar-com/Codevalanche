// The retained image group (Astra 130): with either back end selected, one
// cache and the full 8 MiB image limit. The hash pins its first version read
// from audit/ went with the Node route layer; what stays is the behaviour.
import assert from "node:assert/strict"
import test from "node:test"
import {
  CODEVALANCHE_EXTERNAL_IMAGE_PROXY_MAX_BYTES,
  createCodevalancheExternalImageProxy,
} from "../../lib/desktop/codevalancheDesktopExternalImageProxy.ts"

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
