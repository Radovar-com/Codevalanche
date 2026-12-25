import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// The engine refuses a whole pull request for a longer title or description. "Commit & PR" had made the branch
// and the commit by then, and the person read only that the pull request could not be created.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const engine = /fn create_body\(v: &Value\) -> bool \{[\s\S]*?\n\}/.exec(read("desktop/native/rust/codevalanche-workspace-github/src/boundary.rs"))![0]
const title = Number(/&v\["title"\], 0, (\d+)\)/.exec(engine)?.[1])
const body = Number(/get\("body"\)\.is_none_or\(\|v\| text\(v, 0, (\d+)\)/.exec(engine)?.[1])

/** The limit on the field that shows `value`. */
function fieldLimit(file: string, value: string) {
  const fields = read(`app/studio/_components/${file}`).match(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)!.filter(field => field.includes(`value={${value}}`))
  assert.equal(fields.length, 1, `${file}: one field for ${value}`)
  return Number(/maxLength=\{(\d+)\}/.exec(fields[0])?.[1])
}

test("both pull request forms take as much title and description as the engine, no more and no less", () => {
  assert.ok(title > 0 && body > 0, "the engine's limits were read")
  for (const [file, titleValue, bodyValue] of [
    ["CodevalancheStudioConversationPullRequestBar.tsx", "preview.title", "preview.body"],
    ["CodevalancheStudioGitPullRequestsPanel.tsx", "createTitle", "createBody"],
  ]) {
    assert.equal(fieldLimit(file, titleValue), title, `${file}: title`)
    assert.equal(fieldLimit(file, bodyValue), body, `${file}: description`)
  }
})

test("the review and the line comment fields still match the engine too", () => {
  assert.equal(fieldLimit("CodevalancheStudioPullRequestMergeAndComment.tsx", "body"), body)
})
