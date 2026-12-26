import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
// @ts-expect-error: the checker is a plain .mjs script without type declarations
import { inspectTokens, validateTokens } from "../../scripts/design-tokens/check.mjs"

test("every --cv- token a component reads is defined in the design tokens", () => {
  const { errors } = inspectTokens(".") as { errors: string[] }
  assert.deepEqual(errors, [])
})

test("the other PC's composer takes the composer surface corner, like the local composer", () => {
  const source = readFileSync("app/studio/_components/CodevalancheStudioRemotePcViews.tsx", "utf8")
  const composer = source.split("\n").find((line) => line.includes('data-testid="codevalanche-remote-composer"')) ?? ""
  assert.match(composer, /rounded-\[var\(--cv-radius-surface\)\]/)
})

test("a token used but never defined is reported", () => {
  assert.deepEqual(validateTokens(":root { --cv-radius-panel: 10px; }", ["--cv-radius-card"]), [
    "missing --cv-radius-card; definește tokenul înainte de folosire.",
  ])
})
