import assert from "node:assert/strict"
import test, { mock } from "node:test"

/**
 * Lot G — G2: a node:test file that uses `mock.module`, for the probe.
 *
 * The suites run with `--experimental-test-module-mocks` (package.json and
 * scripts/test-uncovered.mjs). The isolation probe launched files without it,
 * so every file like this one died on "mock.module is not a function" before
 * any test ran, and the sweep recorded a verdict about nothing. Running this
 * file through the probe proves the child can evaluate such a file.
 *
 * Not named `.test.mts`, so no suite glob picks it up on its own.
 */

mock.module("node:os", { namedExports: { hostname: () => "codevalanche-module-mock-probe" } })
const { hostname } = await import("node:os")

test("a module mock is installed in the probed child", () => {
  assert.equal(hostname(), "codevalanche-module-mock-probe")
})
