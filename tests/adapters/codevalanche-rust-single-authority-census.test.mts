import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  RETIRED_CROSS_LANGUAGE_SELECTORS,
  scanCrossLanguageImplementationSelectors,
} from "../../scripts/codevalanche-rust-single-authority-census.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("the census detects an env-driven TypeScript-vs-Rust implementation selector", async () => {
  // Production change caught: a new environment/default switch can keep two
  // implementations live indefinitely. This fixture is the break the census
  // must see, rather than an assertion about the census source text.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-rust-selector-census-"))
  try {
    await fs.mkdir(path.join(root, "lib"), { recursive: true })
    await fs.writeFile(
      path.join(root, "lib", "dualSearch.ts"),
      [
        'const ENGINES = ["typescript", "rust"] as const',
        'const DEFAULT_ENGINE = "typescript"',
        'export function search(env: NodeJS.ProcessEnv = process.env) {',
        '  const engine = env.DEMO_SEARCH_ENGINE || DEFAULT_ENGINE',
        '  return engine === "rust" ? searchWithRust() : searchWithTypeScript()',
        '}',
        '',
      ].join("\n"),
      "utf8",
    )

    const violations = await scanCrossLanguageImplementationSelectors(root)
    assert.equal(violations.length, 1)
    assert.equal(violations[0]?.relativePath, "lib/dualSearch.ts")
    assert.equal(violations[0]?.envDriven, true)
    assert.equal(violations[0]?.branchesBetweenImplementations, true)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("ordinary programming-language metadata is not an implementation selector", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-rust-selector-near-miss-"))
  try {
    await fs.mkdir(path.join(root, "lib"), { recursive: true })
    await fs.writeFile(
      path.join(root, "lib", "fileKinds.ts"),
      'export const FILE_LANGUAGES = ["typescript", "rust"] as const\n',
      "utf8",
    )
    assert.deepEqual(await scanCrossLanguageImplementationSelectors(root), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("Codevalanche has no TypeScript-vs-Rust implementation selector", async () => {
  const violations = await scanCrossLanguageImplementationSelectors(REPO_ROOT)
  assert.deepEqual(
    violations,
    [],
    `cross-language implementation selectors:\n${JSON.stringify(violations, null, 2)}`,
  )
})

test("the lock names every selector retired, so the policy pin is not vacuous", () => {
  assert.deepEqual(RETIRED_CROSS_LANGUAGE_SELECTORS, [
    {
      env: "CODEVALANCHE_WORKSPACE_SEARCH_ENGINE",
      authority: "workspace search candidate selection",
      retiredOn: "2026-08-17",
    },
    {
      env: "CODEVALANCHE_DESKTOP_HARDWARE_ADMISSION_AUTHORITY",
      authority: "desktop hardware admission",
      retiredOn: "2026-08-18",
    },
    {
      env: "CODEVALANCHE_MANAGED_ENGINE_ENGINE",
      authority: "managed local engine backing host",
      retiredOn: "2026-08-18",
    },
    {
      env: "CODEVALANCHE_MANAGED_ENGINE_CONTROL_PLANE",
      authority: "managed local engine control plane",
      retiredOn: "2026-08-18",
    },
    {
      env: "CODEVALANCHE_DESKTOP_PTY_IMPLEMENTATION",
      authority: "desktop PTY implementation",
      retiredOn: "2026-08-18",
    },
  ])
})
