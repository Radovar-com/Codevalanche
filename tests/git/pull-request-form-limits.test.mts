import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { PR_BODY_UTF16, PR_TITLE_UTF16 } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

const wire = { PR_BODY_UTF16, PR_TITLE_UTF16 }

// The engine refuses a whole pull request for a longer title or description. "Commit & PR" had made the branch
// and the commit by then, and the person read only that the pull request could not be created.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const engine = /fn create_body\(v: &Value\) -> bool \{[\s\S]*?\n\}/.exec(read("desktop/native/rust/codevalanche-workspace-github/src/boundary.rs"))![0]
const boundary = read("desktop/native/rust/codevalanche-workspace-github/src/boundary.rs")
const title = Number(/const PR_TITLE_UTF16: usize = (\d+);/u.exec(boundary)?.[1])
const body = Number(/const PR_BODY_UTF16: usize = (\d+);/u.exec(boundary)?.[1])

test("pull request fields and generated suggestions use the native UTF-16 limits", () => {
  assert.equal(title, wire.PR_TITLE_UTF16)
  assert.equal(body, wire.PR_BODY_UTF16)
  assert.match(boundary, /s\.encode_utf16\(\)\.count\(\)/u)
  assert.match(engine, /text\(&v\["title"\], 0, PR_TITLE_UTF16\)/u)
  assert.match(engine, /get\("body"\)\.is_none_or\(\|v\| text\(v, 0, PR_BODY_UTF16\)/u)
  assert.match(boundary, /text\(b, 0, PR_BODY_UTF16\)/u)
  assert.match(boundary, /text\(&v\["body"\], 1, PR_BODY_UTF16\)/u)
  const draft = read("desktop/native/rust/codevalanche-workspace-github/src/lifecycle.rs")
  assert.match(draft, /take\(boundary::PR_TITLE_UTF16\)/u)
  assert.match(draft, /take\(boundary::PR_BODY_UTF16\)/u)
  assert.match(read("app/studio/_components/codevalancheStudioPullRequestFormDefaults.ts"), /commitSubject,\s*PR_TITLE_UTF16,/u)
})

/** The limit on the field that shows `value`. */
function fieldLimit(file: string, value: string) {
  const fields = read(`app/studio/_components/${file}`).match(/<(?:Input|Textarea)\b[\s\S]*?\/>/g)!.filter(field => field.includes(`value={${value}}`))
  assert.equal(fields.length, 1, `${file}: one field for ${value}`)
  const key = /maxLength=\{(PR_TITLE_UTF16|PR_BODY_UTF16)\}/u.exec(fields[0])?.[1]
  assert.ok(key === "PR_TITLE_UTF16" || key === "PR_BODY_UTF16")
  return wire[key]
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
  assert.equal(fieldLimit("CodevalancheStudioPullRequestReviewActions.tsx", "text"), body)
})
