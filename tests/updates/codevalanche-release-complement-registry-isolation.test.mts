import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildUncoveredPlaywrightInvocations,
  buildUncoveredPlaywrightSpecEnvironment,
  createUncoveredPlaywrightRunId,
  runUncoveredPlaywrightTests,
} from "../../scripts/test-uncovered-playwright.mjs"

/**
 * Lane T (2026-09-23). The release complement reused ONE workspace registry
 * across every run; by that morning it held 1,511 registrations, 1,474 of them
 * for folders the specs had already deleted, and every Studio request re-read
 * all of them. These pin the fix: each spec gets an empty registry of its own,
 * nested under the root the caller configured, and nothing changes when the
 * caller configured none.
 */

const FILES = ["tests/e2e/first.spec.ts", "tests/e2e/second.spec.ts"]

function captureSpawnedEnvironments(env: Record<string, string | undefined>, runId: string) {
  const environments: Array<Record<string, string | undefined>> = []
  const status = runUncoveredPlaywrightTests(FILES, {
    env,
    runId,
    write: () => undefined,
    spawnSyncImpl: (_command: string, args: string[], options: { env: Record<string, string | undefined> }) => {
      environments.push(options.env)
      const output = path.resolve(import.meta.dirname, "../..", args[args.indexOf("--output") + 1])
      mkdirSync(output, { recursive: true })
      writeFileSync(path.join(output, "playwright-exact-outcome.json"), JSON.stringify({ spec: args[args.indexOf("--spec") + 1], status: "passed", cases: 1, violations: [] }))
      writeFileSync(path.join(output, "playwright-assertion-receipt.json"), JSON.stringify({ cases: [{ id: "controlled-case", retry: 0, status: "passed", assertionCount: 1 }], violations: [] }))
      return { status: 0 }
    },
  })
  return { status, environments }
}

test("each spec gets its own empty registry, nested under the configured root", () => {
  const configured = path.resolve("C:/qualification/browser-isolated/workspaces")
  const { status, environments } = captureSpawnedEnvironments({
    CODEVALANCHE_WORKSPACE_ROOT: configured,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:/qualification/browser-isolated/profile",
    PATH: "unchanged",
  }, "20260923120000-42")

  assert.equal(status, 0)
  assert.deepEqual(
    environments.map((env) => env.CODEVALANCHE_WORKSPACE_ROOT),
    [
      path.join(configured, "complement", "20260923120000-42", "001"),
      path.join(configured, "complement", "20260923120000-42", "002"),
    ],
    "two specs must never read one registry, and neither may read the configured root the last run filled",
  )
  for (const env of environments) {
    // Only the registry moves; every other isolation setting reaches the spec as given.
    assert.equal(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, "C:/qualification/browser-isolated/profile")
    assert.equal(env.PATH, "unchanged")
    assert.equal(env.FORCE_COLOR, "0")
  }
})

test("two runs never share a registry either", () => {
  const configured = path.resolve("C:/qualification/workspaces")
  const first = captureSpawnedEnvironments({ CODEVALANCHE_WORKSPACE_ROOT: configured }, "20260923120000-1")
  const second = captureSpawnedEnvironments({ CODEVALANCHE_WORKSPACE_ROOT: configured }, "20260923130000-2")
  const firstRoots = new Set(first.environments.map((env) => env.CODEVALANCHE_WORKSPACE_ROOT))
  for (const env of second.environments) {
    assert.equal(firstRoots.has(env.CODEVALANCHE_WORKSPACE_ROOT), false)
  }
  assert.notEqual(
    createUncoveredPlaywrightRunId(new Date("2026-09-23T12:00:00.000Z"), 7),
    createUncoveredPlaywrightRunId(new Date("2026-09-23T12:00:01.000Z"), 7),
  )
  assert.equal(createUncoveredPlaywrightRunId(new Date("2026-09-23T12:00:00.000Z"), 7), "20260923120000-7")
})

test("the legacy spelling is followed, and both spellings name the same registry", () => {
  const configured = path.resolve("C:/legacy/workspaces")
  const [invocation] = buildUncoveredPlaywrightInvocations(["tests/e2e/first.spec.ts"])
  const env = buildUncoveredPlaywrightSpecEnvironment(invocation, {
    env: { CREATOR_WORKSPACE_ROOT: configured },
    runId: "run",
  })
  assert.equal(env.CODEVALANCHE_WORKSPACE_ROOT, path.join(configured, "complement", "run", "001"))
  assert.equal(env.CREATOR_WORKSPACE_ROOT, env.CODEVALANCHE_WORKSPACE_ROOT)
})

test("no configured registry root means no change: the product default stays in force", () => {
  const { environments } = captureSpawnedEnvironments({ PATH: "unchanged" }, "run")
  for (const env of environments) {
    assert.equal(Object.hasOwn(env, "CODEVALANCHE_WORKSPACE_ROOT"), false)
    assert.equal(Object.hasOwn(env, "CREATOR_WORKSPACE_ROOT"), false)
    assert.deepEqual(env, { PATH: "unchanged", FORCE_COLOR: "0" })
  }
})
