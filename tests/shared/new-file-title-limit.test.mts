import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// The engine refuses to create a file whose optional display title is longer than this.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const limit = Number(/body\.get\("title"\)[\s\S]*?Some\((\d+)\)/.exec(read("desktop/native/rust/codevalanche-projects/src/files_validation.rs"))?.[1])
const fields = read("app/studio/_components/CodevalancheStudioCodeWorkspace.tsx").match(/<Input\b[\s\S]*?\/>/g)!
const field = (value: string) => fields.filter(row => row.includes(`value={input.${value}}`))

test("the new file's title takes as many characters as the engine", () => {
  assert.equal(limit, 120)
  assert.equal(field("newFileTitle").length, 1)
  assert.match(field("newFileTitle")[0], new RegExp(`maxLength=\\{${limit}\\}`))
})

test("the new file's path has no limit of its own on the screen", () => {
  assert.equal(field("newFilePath").length, 1)
  assert.doesNotMatch(field("newFilePath")[0], /maxLength/)
})
