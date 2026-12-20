import "../_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { runUnderPoisonedAmbient } from "../_helpers/codevalancheTestSandboxProbe.mts"

/**
 * Lot G — G2: the isolation sweep must be able to evaluate a file that uses
 * `mock.module`.
 *
 * The probe launched each file with the suites' flags minus
 * `--experimental-test-module-mocks`. Every file that installs a module mock
 * then threw "mock.module is not a function" at load, ran zero tests and exited
 * 1, and the sweep still recorded 0 escapes for it: ten files, including the
 * durable-journal and process-tree tests, carried a verdict about code that
 * never ran.
 */
test("a file that installs a module mock is really evaluated under the probe", () => {
  const result = runUnderPoisonedAmbient("tests/_helpers/codevalancheTestSandboxModuleMockProbe.mts", {
    asTestFile: true,
    timeoutMs: 60_000,
  })
  assert.equal(result.timedOut, false, "the module-mock probe timed out")
  assert.equal(
    result.testsRun,
    1,
    `the child must run the probe's one test.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  )
  assert.equal(result.exitCode, 0, `the probe's test failed.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
})
