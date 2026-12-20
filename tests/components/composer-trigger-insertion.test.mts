/**
 * Trigger insertion helpers (V-176).
 *
 * Every case below is graded by the same oracle: after inserting, the caret
 * must sit inside a token that `findStudioComposerTriggerTokenAt` can see.
 * That is the whole product requirement - a sigil the detector cannot find is
 * a button that visibly does nothing.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildStudioComposerTriggerTokenKey,
  findStudioComposerTriggerTokenAt,
  insertStudioComposerTrigger,
  replaceStudioComposerTriggerToken,
  resolveStudioComposerReferenceTriggerAt,
  STUDIO_COMPOSER_REFERENCE_TRIGGERS,
  STUDIO_COMPOSER_TRIGGERS,
  type StudioComposerTrigger,
} from "../../app/studio/_components/codevalancheStudioComposerTriggerModel.ts"
import {
  detectCodevalancheStudioSlashCommandTrigger,
  normalizeCodevalancheStudioHarnessSlashCommands,
  replaceCodevalancheStudioSlashCommandToken,
} from "../../app/studio/_components/codevalancheStudioSlashCommands.ts"

function insert(text: string, caret: number, trigger: StudioComposerTrigger = "@") {
  return insertStudioComposerTrigger({ text, caret, trigger })
}

const MATRIX: {
  name: string
  text: string
  caret: number
  expectedText: string
  expectedCaret: number
}[] = [
  { name: "empty composer", text: "", caret: 0, expectedText: "@", expectedCaret: 1 },
  { name: "at the very start, before text", text: "hello", caret: 0, expectedText: "@ hello", expectedCaret: 1 },
  { name: "after a trailing space", text: "look at ", caret: 8, expectedText: "look at @", expectedCaret: 9 },
  { name: "at the end of a word (mid-word)", text: "look", caret: 4, expectedText: "look @", expectedCaret: 6 },
  { name: "inside a word", text: "lookhere", caret: 4, expectedText: "look @ here", expectedCaret: 6 },
  { name: "after a newline", text: "one\n", caret: 4, expectedText: "one\n@", expectedCaret: 5 },
  { name: "between two words", text: "a b", caret: 2, expectedText: "a @ b", expectedCaret: 3 },
]

for (const testCase of MATRIX) {
  test(`insertion: ${testCase.name}`, () => {
    const result = insert(testCase.text, testCase.caret)
    assert.equal(result.text, testCase.expectedText)
    assert.equal(result.caret, testCase.expectedCaret)
    assert.equal(result.changed, true)
  })

  test(`insertion leaves a detectable token: ${testCase.name}`, () => {
    const result = insert(testCase.text, testCase.caret)
    const token = findStudioComposerTriggerTokenAt(result.text, result.caret, "@")
    assert.notEqual(token, null, `no token after inserting into ${JSON.stringify(testCase.text)}`)
    assert.equal(token?.query, "")
  })
}

for (const trigger of STUDIO_COMPOSER_TRIGGERS) {
  test(`idempotence: inserting "${trigger}" twice does not double the sigil`, () => {
    const once = insert("look at ", 8, trigger)
    const twice = insertStudioComposerTrigger({ text: once.text, caret: once.caret, trigger })
    assert.equal(twice.text, once.text)
    assert.equal(twice.caret, once.caret)
    assert.equal(twice.changed, false)
  })

  test(`idempotence holds mid-word too for "${trigger}"`, () => {
    const once = insert("look", 4, trigger)
    const twice = insertStudioComposerTrigger({ text: once.text, caret: once.caret, trigger })
    assert.equal(twice.text, once.text)
    assert.equal(twice.changed, false)
  })

  test(`inserting "${trigger}" while already typing a query of the same trigger is a no-op`, () => {
    const text = `ping ${trigger}rout`
    const result = insertStudioComposerTrigger({ text, caret: text.length, trigger })
    assert.equal(result.text, text)
    assert.equal(result.caret, text.length)
    assert.equal(result.changed, false)
  })
}

test("different triggers do not suppress each other", () => {
  const at = insert("ping ", 5, "@")
  const hash = insertStudioComposerTrigger({ text: at.text, caret: at.caret, trigger: "#" })
  assert.equal(hash.changed, true)
  assert.equal(hash.text, "ping @ #")
})

test("an out-of-range caret is clamped instead of corrupting the text", () => {
  assert.equal(insert("abc", 99).text, "abc @")
  assert.equal(insert("abc", -5).text, "@ abc")
  assert.equal(insert("abc", Number.NaN).text, "@ abc")
})

test("a trigger glued to the end of a word is NOT a token - this is why mid-word inserts a space", () => {
  assert.equal(findStudioComposerTriggerTokenAt("look@", 5, "@"), null)
})

test("a doubled sigil is NOT a token - this is what idempotence protects", () => {
  assert.equal(findStudioComposerTriggerTokenAt("ping @@", 7, "@"), null)
  assert.equal(findStudioComposerTriggerTokenAt("ping @ro@ut", 11, "@"), null)
})

test("a text that already contains a doubled sigil recovers into a detectable token", () => {
  const result = insert("ping @@", 7)
  assert.equal(result.changed, true)
  assert.notEqual(findStudioComposerTriggerTokenAt(result.text, result.caret, "@"), null)
})

test("the slash insertion agrees with the shipped slash-command detector", () => {
  const result = insert("run the", 7, "/")
  assert.equal(result.text, "run the /")
  const detected = detectCodevalancheStudioSlashCommandTrigger({
    value: result.text,
    selectionStart: result.caret,
  })
  assert.notEqual(detected, null)
  assert.equal(detected?.start, result.caret - 1)
  assert.equal(detected?.query, "")
})

test("token detection reports the query typed after the sigil", () => {
  const token = findStudioComposerTriggerTokenAt("ping @rout", 10, "@")
  assert.deepEqual(token, { start: 5, end: 10, query: "rout" })
})

test("replacing a token substitutes the completion and parks the caret after it", () => {
  const replaced = replaceStudioComposerTriggerToken({
    text: "ping @rout",
    caret: 10,
    trigger: "@",
    replacement: "file://lib/ai/router.ts",
  })
  assert.notEqual(replaced, null)
  assert.equal(replaced?.text, "ping file://lib/ai/router.ts ")
  assert.equal(replaced?.caret, replaced?.text.length)
})

test("replacing a token keeps the text that followed it", () => {
  const replaced = replaceStudioComposerTriggerToken({
    text: "ping @rout and stop",
    caret: 10,
    trigger: "@",
    replacement: "X",
  })
  assert.equal(replaced?.text, "ping X and stop")
})

test("a stale menu selection cannot rewrite text when the caret left the token", () => {
  assert.equal(
    replaceStudioComposerTriggerToken({
      text: "ping rout",
      caret: 9,
      trigger: "@",
      replacement: "X",
    }),
    null,
  )
})

/**
 * THE OPEN RULE (V-176 gap 1).
 *
 * "Typing @ opens the menu" and "the menu closes when the caret leaves the
 * token" are the same question asked twice. These pin that one function answers
 * it, so the two halves cannot drift into disagreeing about what a token is.
 */
test("the reference triggers are the sigils that get a pick menu - never the slash", () => {
  assert.deepEqual([...STUDIO_COMPOSER_REFERENCE_TRIGGERS], ["@", "#"])
  assert.equal(STUDIO_COMPOSER_REFERENCE_TRIGGERS.includes("/" as never), false)
  for (const trigger of STUDIO_COMPOSER_REFERENCE_TRIGGERS) {
    assert.equal(STUDIO_COMPOSER_TRIGGERS.includes(trigger), true)
  }
})

for (const trigger of STUDIO_COMPOSER_REFERENCE_TRIGGERS) {
  test(`typing "${trigger}" at a boundary resolves to an open menu`, () => {
    assert.equal(resolveStudioComposerReferenceTriggerAt(trigger, 1), trigger)
    assert.equal(resolveStudioComposerReferenceTriggerAt(`look at ${trigger}`, 9), trigger)
    assert.equal(resolveStudioComposerReferenceTriggerAt(`look at ${trigger}rou`, 12), trigger)
  })

  test(`typing "${trigger}" mid-word does NOT open the menu`, () => {
    assert.equal(resolveStudioComposerReferenceTriggerAt(`look${trigger}`, 5), null)
  })

  test(`the caret leaving the "${trigger}" token closes it by the same rule`, () => {
    const text = `look at ${trigger}rou more`
    // Caret still inside the token.
    assert.equal(resolveStudioComposerReferenceTriggerAt(text, 12), trigger)
    // Caret past the whitespace that ends it.
    assert.equal(resolveStudioComposerReferenceTriggerAt(text, text.length), null)
  })
}

test("the open rule and the close rule are literally the same token finder", () => {
  const cases: [string, number][] = [
    ["", 0], ["@", 1], ["a@", 2], ["ping @ro", 8], ["ping @ro ", 9],
    ["#tag", 4], ["a #tag b", 5], ["@@", 2], ["ping @ro@u", 10], ["one\n@", 5],
  ]
  for (const [text, caret] of cases) {
    const resolved = resolveStudioComposerReferenceTriggerAt(text, caret)
    const byFinder = STUDIO_COMPOSER_REFERENCE_TRIGGERS
      .find((trigger) => findStudioComposerTriggerTokenAt(text, caret, trigger) !== null) ?? null
    assert.equal(resolved, byFinder, `disagreement on ${JSON.stringify(text)}@${caret}`)
  }
})

test("a doubled sigil does not open the menu - the same rule that makes it undetectable", () => {
  assert.equal(resolveStudioComposerReferenceTriggerAt("ping @@", 7), null)
})

test("the dismissal key identifies the token, so a NEW token reopens the menu", () => {
  const first = buildStudioComposerTriggerTokenKey("ping @ro", 8, "@")
  // Same token, more query typed: same key, so Escape keeps holding.
  assert.equal(buildStudioComposerTriggerTokenKey("ping @rout", 10, "@"), first)
  // A different token: a different key, so the menu is free to open again.
  assert.notEqual(buildStudioComposerTriggerTokenKey("ping @ro and @x", 15, "@"), first)
  // No token at all: nothing to remember.
  assert.equal(buildStudioComposerTriggerTokenKey("ping rout", 9, "@"), null)
})

/**
 * WHY THE SLASH MENU KEEPS ITS OWN REPLACER.
 *
 * The trigger replacer appends a trailing space so a picked reference does not
 * glue onto the next word. Slash commands carry LITERAL insert texts that
 * already own their trailing whitespace, so routing them through it would spell
 * them wrong - `/preview` would become `/preview ` and stop matching exactly.
 */
test("slash-command insert texts are NOT routed through the reference replacer", () => {
  const insertTexts = normalizeCodevalancheStudioHarnessSlashCommands([
    { name: "preview", description: "Open preview" },
    { name: "review", description: "Review changes" },
  ])
    .filter((command) => command.kind === "insert" && command.insertText)
    .map((command) => command.insertText as string)
  assert.equal(insertTexts.length > 0, true, "no insert commands found - the corpus moved")

  let wouldBeMisspelled = 0
  for (const insertText of insertTexts) {
    const trigger = detectCodevalancheStudioSlashCommandTrigger({ value: "/x", selectionStart: 2 })
    assert.notEqual(trigger, null)
    const correct = replaceCodevalancheStudioSlashCommandToken("/x", trigger!, insertText)
    assert.equal(correct.value, insertText, "the slash replacer inserts the text verbatim")

    const throughReferenceReplacer = replaceStudioComposerTriggerToken({
      text: "/x",
      caret: 2,
      trigger: "/",
      replacement: insertText,
    })
    assert.notEqual(throughReferenceReplacer, null)
    if (throughReferenceReplacer!.text !== insertText) wouldBeMisspelled += 1
  }
  assert.equal(
    wouldBeMisspelled,
    insertTexts.length,
    "EVERY slash insert text is misspelled by the reference replacer - that is why it keeps its own",
  )
  // The concrete shape of the damage, so this test explains itself when it fails.
  assert.equal(
    replaceStudioComposerTriggerToken({ text: "/x", caret: 2, trigger: "/", replacement: "/preview" })?.text,
    "/preview ",
  )
})
