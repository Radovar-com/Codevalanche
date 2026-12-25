import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { filterCodevalancheFeedbackText } from "../../lib/codevalanche/accounts/codevalancheFeedbackSecretFilter.ts"
import { redactCodevalancheDiagnosticText } from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"

// `desktop_diagnostic_redaction.rs` runs the same cases through the native copy.
const cases: [string, string][] = JSON.parse(readFileSync(new URL("../fixtures/home-folder-names.json", import.meta.url), "utf8"))

test("a home folder leaves a text whole, and the lines after it stay", () => {
  for (const [raw, kept] of cases) {
    assert.equal(redactCodevalancheDiagnosticText(raw).text, kept)
    assert.equal(redactCodevalancheDiagnosticText(kept).text, kept)
  }
})

test("feedback keeps the lines after a home folder", () => {
  const text = "My project is in C:\\Users\\Ana and the app crashes when I click Run.\nThanks"
  assert.equal(filterCodevalancheFeedbackText(text, 4000), text.replace("C:\\Users\\Ana and the", "<home>"))
})

test("no word of a name is left, whatever stands around it", () => {
  const names = ["Ana", "ana", "ana popescu", "Ana Popescu", "ana maria popescu", "Ana Maria Popescu", "Juan de la Cruz", "O'Brien Liam",
    "Prof. Popescu", "Ștefan Țepeș", "王 小明", "мария иванова", "ANA POPESCU", "Ana (Work)", "Ana Maria Elena Popescu"]
  const around = [(p: string) => p, (p: string) => `${p}\nnext`, (p: string) => `${p}\r\nnext`, (p: string) => `in ${p} the build fails\nnext`,
    (p: string) => `(${p})\nx`, (p: string) => `"${p}" x\ny`, (p: string) => `'${p}' x\ny`, (p: string) => `${p}, ${p}: x\ny`, (p: string) => `${p}> x`,
    (p: string) => `${p}\\src\\a.ts x`, (p: string) => `${p}/src x/y`, (p: string) => `${p} ENOENT\nx`, (p: string) => JSON.stringify({ cwd: p, a: 1 })]
  for (const folder of ["C:\\Users\\", "c:/users/", "D:\\\\Users\\\\", "/Users/", "/mnt/c/Users/"]) {
    for (const name of names) for (const place of around) {
      const { text } = redactCodevalancheDiagnosticText(place(folder + name))
      for (const word of name.split(/[ ()]+/u).filter((part) => part.length > 2)) assert.ok(!text.includes(word), `${place(folder + name)} -> ${text}`)
    }
  }
})

test("nothing that 1.1.90 hid is shown", () => {
  const before = (text: string) => text
    .replace(/(?:[A-Za-z]:)?(?:\\+|\/)Users(?:\\+|\/)[^\\/"<>\r\n]+(?=\\|\/|"|$)/gi, "<home>")
    .replace(/\/(?:Users|home)\/[^/"<>\r\n]+(?=\/|"|$)/g, "<home>")
  const count = (text: string, word: string) => text.split(word).length - 1
  const places = ["C:\\Users\\", "c:/users/", "/Users/", "/home/", "C:\\\\Users\\\\", "/api/users/"]
  const names = ["one two", "one", "One Two Three", "one two three four five", "one (two)", "one, two", "one. two"]
  const ends = ["", " six", " six seven eight", " six\nnine", "\\six seven", "/six seven", "\" six", "' six", ") six a/b", "> six", " six C:\\Users\\ten eleven", " six /home/ten eleven", ": six \"seven\""]
  for (const place of places) for (const name of names) for (const end of ends) {
    // A Linux name ends at a separator of either kind.
    if (place === "/home/" && end.startsWith("\\")) continue
    const raw = `zero ${place}${name}${end}`
    const { text } = redactCodevalancheDiagnosticText(raw)
    for (const word of raw.match(/\w{3,}/gu) ?? []) {
      if (!/^(?:users|home)$/iu.test(word)) assert.ok(count(text, word) <= count(before(raw), word), `${raw} -> ${text}`)
    }
  }
})

test("a long line of words after a home folder is read quickly", () => {
  const started = performance.now()
  redactCodevalancheDiagnosticText("C:\\Users\\Ana " + "Word word (x) ".repeat(20_000))
  redactCodevalancheDiagnosticText("C:\\Users\\Ana (x y ".repeat(20_000))
  redactCodevalancheDiagnosticText("C:\\Users\\Ana" + " de la".repeat(40_000))
  assert.ok(performance.now() - started < 5_000)
})
