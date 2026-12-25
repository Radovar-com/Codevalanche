import assert from "node:assert/strict"
import test from "node:test"
import { parseDiffPatch } from "../../app/studio/_components/codevalancheStudioDiffModel.ts"
import { normalizeUnifiedDiffPath } from "../../app/studio/_components/codevalancheUnifiedDiffText.ts"

// The engine writes a file name in a diff as Git does: quoted, a byte outside ASCII in octal
// (`quote_path` in `agents_owners_artifacts_diff.rs`; `agents_owners_artifacts_tests.rs` pins the same form).
const QUOTED = String.raw`"b/docs/\310\230edin\310\233\304\203.ts"`

test("a quoted file name in a diff is read as the real name", () => {
  assert.equal(normalizeUnifiedDiffPath(QUOTED), "docs/Ședință.ts")
  assert.equal(normalizeUnifiedDiffPath(String.raw`"a/spune \"da\".md"`), 'spune "da".md')
  const rows = parseDiffPatch(`diff --git ${QUOTED.replace("b/", "a/")} ${QUOTED}\n--- ${QUOTED.replace("b/", "a/")}\n+++ ${QUOTED}\n@@ -1 +1 @@\n-a\n+b\n`)
  assert.equal(rows.at(-1)?.path, "docs/Ședință.ts")
})

// Git ends a name holding a space with a tab.
test("a file name with a space is read without the tab after it", () => {
  const rows = parseDiffPatch("diff --git a/my app.ts b/my app.ts\n--- a/my app.ts\t\n+++ b/my app.ts\t\n@@ -1 +1 @@\n-a\n+b\n")
  assert.equal(rows.at(-1)?.path, "my app.ts")
})

test("control: plain, spaced and missing sides keep their names", () => {
  assert.equal(normalizeUnifiedDiffPath("b/src/app.ts"), "src/app.ts")
  assert.equal(normalizeUnifiedDiffPath("/dev/null"), "/dev/null")
  assert.equal(normalizeUnifiedDiffPath('"b/broken\\'), "broken\\")
  const deleted = parseDiffPatch("diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n")
  assert.equal(deleted.at(-1)?.path, "x.ts")
})
