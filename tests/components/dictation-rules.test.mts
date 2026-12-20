import test from "node:test"
import assert from "node:assert/strict"
import { correctDictation, dictionary, dictionaryScope, updateWord } from "../../app/studio/_components/dictationWords.ts"
import { indexCodevalancheVoiceCodeNames, writeCodevalancheVoiceCodeNames } from "../../lib/codevalanche/voice/codevalancheVoiceCodeNames.ts"

const scope = dictionaryScope({ tenantId: "demo", userId: "demo" }, "one")!
const index = indexCodevalancheVoiceCodeNames(["BlueSky", "BlueSky.ts"])
const apply = (text: string) => correctDictation(text, scope, part => writeCodevalancheVoiceCodeNames(part, index))

test.beforeEach(() => {
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } })
})

test("explicit spellings win before project guesses, preserve surrounding spaces and never chain", () => {
  localStorage.setItem(scope.all, JSON.stringify([["blue sky", "Nor"], ["nor", "Alt"], ["șir", "Șir Nou"], ["blue", "B"]]))
  assert.equal(apply("  BLUE  \tsky,  nor! s\u0326ir șiruri sir. "), "  Nor,  Alt! Șir Nou șiruri sir. ")
  assert.equal(apply("blue\nsky"), "B\nsky")
  assert.equal(apply("blue\u00a0sky"), "Nor")
  assert.equal(apply("x_nor nor-x nor+ nor# @nor /nor nor.ts"), "x_nor nor-x nor+ nor# @nor /nor nor.ts")
})

test("literal spans survive the dictionary and workspace spelling pass", () => {
  updateWord(scope.all, "nor", "NorX")
  for (const literal of [
    "https://demo.invalid/?a=1,nor", "https://x.invalid/(nor)", "src/bluesky.ts", "nor@example.invalid",
    '"C:\\work dir\\demo nor file.ts"', "'./demo nor file.ts'", "`trim nor now`", "```ts\nnor\n```",
    "www.test.invalid?q=nor,nor", "call(nor)", "call(1, nor, 3)", "const x = nor;", "let nor = blueSky", "const x = f(nor) + nor;", "f(x(nor), nor)", "x = nor + 1", "--flag=nor",
  ]) {
    assert.equal(apply("nor!\n" + literal + "\nnor"), "NorX!\n" + literal + "\nNorX", literal)
  }
  assert.equal(apply("nor; nor, https://demo.invalid/a,nor nor"), "NorX; NorX, https://demo.invalid/a,nor NorX")
  assert.equal(apply("nor, `nor nor` apoi nor"), "NorX, `nor nor` apoi NorX")
})

test("protect keeps the exact input even inside longer rules, ignoring it and restoring are reversible", () => {
  updateWord(scope.all, "blue sky", "Nor")
  updateWord(scope.project!, "sky", "sky", { protect: true })
  assert.equal(apply("blue  SKY"), "blue  SKY")
  updateWord(scope.project!, "sky", "sky", { protect: true, ignored: true })
  assert.equal(apply("blue  SKY"), "Nor")
  updateWord(scope.project!, "sky", "sky", { protect: true })
  updateWord(scope.all, "blue sky", null)
  assert.equal(apply("blue SKY"), "blue SKY")
  updateWord(scope.project!, "sky", null)
  assert.equal(apply("blue SKY"), "BlueSky")
})

test("a rename writes once, refuses collisions, corrupt data and unavailable storage without losing the previous rule", () => {
  assert.equal(dictionaryScope(null), undefined)
  const key = scope.all
  updateWord(key, "one", "First")
  updateWord(key, "two", "Second")
  const before = dictionary(key)
  assert.equal(updateWord(key, "TWO", "Third", {}, "one"), null)
  assert.deepEqual(dictionary(key), before)
  assert.equal(updateWord(key, "three", "/command", {}, "one"), null)
  assert.deepEqual(dictionary(key), before)
  assert.ok(updateWord(key, "three", "Third", {}, "one"))
  assert.equal(apply("one two three"), "one Second Third")
  localStorage.setItem(key, JSON.stringify([["two", "Second", { ignored: "false" }]]))
  assert.equal(dictionary(key), null)
  localStorage.setItem(key, "broken")
  assert.equal(updateWord(key, "two", "Other"), null)
  assert.equal(localStorage.getItem(key), "broken")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked") } })
  assert.equal(updateWord(key, "two", "Other"), null)
  assert.equal(apply("two"), "two")
})

test("names use whole words, composed diacritics and equivalent internal apostrophes inside quotes", () => {
  assert.ok(updateWord(scope.all, "o'neil", "O’Neil"))
  assert.ok(updateWord(scope.all, "șerban o’neil", "Șerban O'Neil"))
  assert.equal(updateWord(scope.all, "S\u0326ERBAN   O'NEIL", "Conflict", {}, null), null)
  assert.equal(apply("„S\u0326ERBAN   O'Neil”, «O’NEIL», ‘O'Neil’! serban, o'neill."),
    "„Șerban O'Neil”, «O’Neil», ‘O’Neil’! serban, o'neill.")
  assert.equal(updateWord(scope.all, "bad", "O' Neil"), null)
  assert.equal(apply("O'Neil's"), "O'Neil's")
})

test("overlapping protected names keep the entire union out of rules and project spelling", () => {
  updateWord(scope.all, "ana maria", "ana maria", { protect: true })
  updateWord(scope.all, "maria blue sky", "maria blue sky", { protect: true })
  updateWord(scope.project!, "blue sky", "Nor")
  assert.equal(apply("ana  MARIA blue sky, blue sky"), "ana  MARIA blue sky, Nor")
  updateWord(scope.project!, "blue sky", null)
  assert.equal(apply("ana  MARIA blue sky, blue sky"), "ana  MARIA blue sky, BlueSky")
  updateWord(scope.all, "maria blue sky", "maria blue sky", { protect: true, ignored: true })
  assert.equal(apply("ana  MARIA blue sky"), "ana  MARIA BlueSky")
})

test("already expanded names stay intact without suppressing a longer explicit source", () => {
  updateWord(scope.all, "ana", "Ana Pop")
  updateWord(scope.all, "mara", "Dr Mara")
  updateWord(scope.all, "ana pop ion", "APi")
  assert.equal(apply("Ana Pop, ana, Dr Mara, mara, ana pop ion!"), "Ana Pop, Ana Pop, Dr Mara, Dr Mara, APi!")
  updateWord(scope.project!, "ana pop", "AP")
  assert.equal(apply("ana, Ana Pop"), "Ana Pop, AP")
})

test("command arguments and quoted paths survive both spelling passes between dictated phrases", () => {
  updateWord(scope.all, "nor", "NorX")
  const commands = [
    "git switch nor", "npm run nor", "$ echo blue sky", "/review nor", "Get-Content nor",
    "pnpm run nor -- blue sky", "git checkout nor", "git add `file` nor",
  ]
  const lines = commands.join("\r\n")
  assert.equal(apply("nor\r\n" + lines + "\r\nnor"), "NorX\r\n" + lines + "\r\nNorX")
  updateWord(scope.all, "status", "StatusX")
  assert.equal(apply("status, git status"), "StatusX, git status")
  assert.equal(apply("nor: git checkout nor"), "NorX: git checkout nor")
  assert.equal(apply("nor apoi git switch nor"), "NorX apoi git switch nor")
  assert.equal(apply("nor C:/demo nor"), "NorX C:/demo NorX")
  assert.equal(apply("nor\ngit add ~~~\nnor\n~~~\nnor"), "NorX\ngit add ~~~\nnor\n~~~\nNorX")
  for (const path of ["--file=„./demo nor file.ts”", '--file="C:\\work dir\\demo nor blue sky file.ts"', "--path='./demo nor file.ts'", "„C:\\demo nor blue sky file.ts”"]) {
    assert.equal(apply("nor " + path + " nor"), "NorX " + path + " NorX")
  }
  assert.equal(apply("git și nor, nor /tmp/nor nor"), "git și NorX, NorX /tmp/nor NorX")
})
