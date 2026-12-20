// Construction defect 4 (3 Dec 2026): discovery called any failure whose
// sentence held "aborted" a timeout. A peer that drops the connection is a
// failed fetch with its real cause; only the call's own deadline is a timeout.

import assert from "node:assert/strict"
import test from "node:test"

import { discoverCodevalancheDesktopLocalModels as discover } from "../../lib/desktop/local-models/codevalancheDesktopLocalModelDiscoveryClient.ts"

test("a dropped connection is a fetch failure, not a timeout", async () => {
  const fetchImpl = (async () => { throw new Error("Client network socket disconnected: connection aborted by peer") }) as typeof fetch
  const result = await discover({ providerId: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", fetchImpl, timeoutMs: 60_000 })
  assert.match(result.error ?? "", /^Discovery fetch failed: .*connection aborted by peer/)
})

test("the call's own deadline is still a timeout", async () => {
  const fetchImpl = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")))
  })) as typeof fetch
  const result = await discover({ providerId: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", fetchImpl, timeoutMs: 20 })
  assert.equal(result.error, "Discovery timed out after 20ms")
})
