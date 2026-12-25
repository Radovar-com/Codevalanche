import assert from "node:assert/strict"
import test from "node:test"
import { registerHooks } from "node:module"
import { findCodevalancheHarness } from "../../lib/ai/codevalancheHarnessRegistry.ts"
import {
  resolveCodevalancheDesktopDeepseekHarnessEntry as resolveEntry,
} from "../../scripts/harnesses/deepseekHarnessCheckout.ts"

test("provisioning reads the product pin without loading the external agent provider", async () => {
  const resolved: string[] = []
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context)
      resolved.push(result.url)
      return result
    },
  })
  try {
    const cli = await import("../../scripts/provision-deepseek-harness.mjs")
    assert.equal(cli.readDeepseekHarnessPin().commit, findCodevalancheHarness("deepseek-harness")?.upstreamPin?.commit)
    assert.ok(resolved.some(url => url.endsWith("/harnesses/deepseekHarnessCheckout.ts")))
    assert.ok(!resolved.some(url => url.endsWith("/deepseekHarnessExternalAgentProvider.ts")))
  } finally { hooks.deregister() }
})

test("checkout identity, cleanliness, artifacts and executable closure remain mandatory", () => {
  const commit = findCodevalancheHarness("deepseek-harness")?.upstreamPin?.commit
  assert.ok(commit)
  const input = {
    repoRoot: "fixture",
    exists: () => true,
    inspectCheckout: () => ({ commit, clean: true }),
    verifyClosure: (_entry: unknown, expected: string) => expected === commit,
  }
  assert.ok(resolveEntry(input))
  assert.equal(resolveEntry({ ...input, exists: () => false }), null)
  assert.equal(resolveEntry({ ...input, inspectCheckout: () => null }), null)
  assert.equal(resolveEntry({ ...input, inspectCheckout: () => ({ commit, clean: false }) }), null)
  assert.equal(resolveEntry({ ...input, inspectCheckout: () => ({ commit: "other", clean: true }) }), null)
  assert.equal(resolveEntry({ ...input, verifyClosure: () => false }), null)
})
