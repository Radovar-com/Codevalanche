import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// The engine refuses to create a file whose optional display title is longer than this.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const owner = read("desktop/native/rust/codevalanche-projects/src/files.rs")
const validation = read("desktop/native/rust/codevalanche-projects/src/files_validation.rs")
const typed = (value: string) => ({ value, selectionEnd: value.length, setSelectionRange() {} })
const limit = Number(/const WORKSPACE_FILE_TITLE_SCALARS: usize = (\d+)/u.exec(validation)?.[1])
const fields = read("app/studio/_components/CodevalancheStudioCodeWorkspace.tsx").match(/<Input\b[\s\S]*?\/>/g)!
const field = (value: string) => fields.filter(row => row.includes(`value={input.${value}}`))

test("the new file's title takes as many characters as the engine", async () => {
  assert.equal(limit, 120)
  assert.equal(field("newFileTitle").length, 1)
  assert.match(validation, /body\.get\("title"\)[\s\S]*?Some\(WORKSPACE_FILE_TITLE_SCALARS\)/u)
  assert.match(owner, /s\.chars\(\)\.count\(\) > validation::WORKSPACE_FILE_TITLE_SCALARS/u)
  assert.doesNotMatch(field("newFileTitle")[0], /maxLength/u)
  assert.match(field("newFileTitle")[0], /input\.onChangeNewFileTitle\(limitTypedWorkspaceFileTitle\(event\.target\)\)/u)
  const { limitTypedWorkspaceFileTitle } = await import("../../lib/codevalanche/workspace/workspaceTextLimits.ts")
  for (const point of ["a", "🌍"]) {
    const full = point.repeat(limit)
    assert.equal(limitTypedWorkspaceFileTitle(typed(full)), full)
    assert.equal(limitTypedWorkspaceFileTitle(typed(full + "!")), full)
  }
})

test("the new file's path has no limit of its own on the screen", () => {
  assert.equal(field("newFilePath").length, 1)
  assert.doesNotMatch(field("newFilePath")[0], /maxLength/)
})
