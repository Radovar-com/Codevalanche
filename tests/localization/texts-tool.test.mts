import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { problemsOf } from "../../scripts/texts/rules.mjs"

const REPO = path.resolve(import.meta.dirname, "../..")

test("renaming one text still notices another English text changed by hand", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "texts-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(path.join(REPO, "lib/localization/texts"), path.join(root, "lib/localization/texts"), { recursive: true })
  const english = path.join(root, "lib/localization/texts/en/app.json")
  const texts = JSON.parse(readFileSync(english, "utf8")) as Record<string, string>
  const [changed, renamed] = Object.keys(texts).filter((key) => typeof texts[key] === "string")
  writeFileSync(english, `${JSON.stringify({ ...texts, [changed!]: "Changed by hand" }, null, 2)}\n`)
  execFileSync(process.execPath, [path.join(REPO, "scripts/texts/texts.mjs"), "--root", root, "rename", renamed!, `${renamed}Renamed`])
  const state = JSON.parse(readFileSync(path.join(root, "lib/localization/texts/ro/state.json"), "utf8")) as { pending: Record<string, string> }
  assert.equal(state.pending[changed!], "English changed")
})

test("a translation with a tag the English does not have is refused, in capitals too", () => {
  for (const text of ["Salut <script>", "Salut <SCRIPT src=x>", "Salut </B>"]) {
    assert.match(problemsOf("Hello", text, { formattingLocale: "ro-RO" }).join(), /^tags: /, text)
  }
  assert.deepEqual(problemsOf("Hello <b>you</b>", "Salut <b>ție</b>", { formattingLocale: "ro-RO" }), [])
})
