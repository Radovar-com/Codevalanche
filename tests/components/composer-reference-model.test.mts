/**
 * The unified composer reference model (V-183 + V-38 + the V-102/V-103
 * projection).
 *
 * The two properties that matter here are round-trip and fail-closed refusal.
 * Round-trip is what lets a reference survive a durable draft: the draft
 * stores spellings, and the composer must get the same typed value back.
 * Fail-closed is what keeps an unreadable reference from becoming either
 * silence (dropped context) or prose (`thread://abc` shipped as literal text
 * for a provider to hallucinate around).
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildStudioComposerReferencePromptContext,
  composeStudioComposerPromptFromReferenceSpellings,
  composeStudioComposerPromptWithReferences,
  formatStudioComposerReference,
  formatStudioComposerReferenceChipLabel,
  formatStudioComposerReferenceRefusal,
  parseStudioComposerReference,
  resolveStudioComposerReferences,
  type StudioComposerReference,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"

const ROUND_TRIP_CASES: { name: string; reference: StudioComposerReference; spelling: string }[] = [
  {
    name: "file without lines",
    reference: { kind: "file", path: "app/studio/page.tsx", lines: null },
    spelling: "file://app/studio/page.tsx",
  },
  {
    name: "file with a line span",
    reference: { kind: "file", path: "lib/ai/router.ts", lines: { start: 10, end: 42 } },
    spelling: "file://lib/ai/router.ts?lines=10-42",
  },
  {
    name: "file whose name has a space and a hash",
    reference: { kind: "file", path: "docs/release notes #4.md", lines: null },
    spelling: "file://docs/release%20notes%20%234.md",
  },
  {
    name: "thread",
    reference: { kind: "thread", threadId: "conv_01H9" },
    spelling: "thread://conv_01H9",
  },
  {
    name: "quote",
    reference: {
      kind: "quote",
      messageId: "msg_7",
      range: { start: 4, end: 19 },
      text: "the router picks",
      truncated: false,
    },
    spelling: "quote://msg_7?range=4-19&text=the%20router%20picks",
  },
  {
    name: "truncated multi-line quote",
    reference: {
      kind: "quote",
      messageId: "msg_7",
      range: { start: 0, end: 12 },
      text: "line one\nand",
      truncated: true,
    },
    spelling: "quote://msg_7?range=0-12&text=line%20one%0Aand&truncated=1",
  },
  {
    name: "attachment",
    reference: { kind: "attachment", attachmentId: "att_9", fileName: "trace.log" },
    spelling: "attachment://att_9?name=trace.log",
  },
]

for (const testCase of ROUND_TRIP_CASES) {
  test(`canonical spelling: ${testCase.name}`, () => {
    assert.equal(formatStudioComposerReference(testCase.reference), testCase.spelling)
  })

  test(`round-trip: ${testCase.name}`, () => {
    const parsed = parseStudioComposerReference(formatStudioComposerReference(testCase.reference))
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    assert.deepEqual(parsed.reference, testCase.reference)
  })
}

test("a Windows-spelled file path normalizes and then round-trips as POSIX", () => {
  const parsed = parseStudioComposerReference("file://app\\studio\\page.tsx")
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.reference, { kind: "file", path: "app/studio/page.tsx", lines: null })
  assert.equal(formatStudioComposerReference(parsed.reference), "file://app/studio/page.tsx")
})

const REFUSAL_CASES: { name: string; spelling: string; reason: string }[] = [
  { name: "empty", spelling: "   ", reason: "empty-spelling" },
  { name: "no scheme", spelling: "app/studio/page.tsx", reason: "unknown-scheme" },
  { name: "prose that merely mentions a path", spelling: "see file app/x.ts", reason: "unknown-scheme" },
  { name: "unknown scheme", spelling: "spec://SPEC-1", reason: "unknown-scheme" },
  { name: "http is not a composer reference", spelling: "https://example.com/x", reason: "unknown-scheme" },
  { name: "scheme with no identity", spelling: "thread://", reason: "missing-identity" },
  { name: "file with no path", spelling: "file://", reason: "missing-identity" },
  { name: "quote with no range", spelling: "quote://msg_7?text=hi", reason: "malformed-range" },
  { name: "quote with a backwards range", spelling: "quote://msg_7?range=9-2&text=hi", reason: "malformed-range" },
  { name: "quote with an empty range", spelling: "quote://msg_7?range=5-5&text=hi", reason: "malformed-range" },
  { name: "quote with a non-numeric range", spelling: "quote://msg_7?range=a-b&text=hi", reason: "malformed-range" },
  { name: "quote with no text", spelling: "quote://msg_7?range=0-4", reason: "missing-identity" },
  { name: "file with a zero line", spelling: "file://a.ts?lines=0-4", reason: "malformed-lines" },
  { name: "file with a backwards line span", spelling: "file://a.ts?lines=40-4", reason: "malformed-lines" },
  { name: "traversal out of the project", spelling: "file://../../etc/passwd", reason: "path-traversal" },
  { name: "traversal hidden mid-path", spelling: "file://app/../../secrets.env", reason: "path-traversal" },
  { name: "attachment with no name", spelling: "attachment://att_9", reason: "missing-identity" },
  { name: "broken percent-encoding", spelling: "thread://%E0%A4%A", reason: "malformed-query" },
  { name: "malformed query pair", spelling: "file://a.ts?lines", reason: "malformed-query" },
  { name: "repeated query key", spelling: "file://a.ts?lines=1-2&lines=3-4", reason: "malformed-query" },
  { name: "non-boolean truncated flag", spelling: "quote://m?range=0-2&text=hi&truncated=maybe", reason: "malformed-query" },
]

for (const testCase of REFUSAL_CASES) {
  test(`refused, never dropped and never literal: ${testCase.name}`, () => {
    const parsed = parseStudioComposerReference(testCase.spelling)
    assert.equal(parsed.ok, false, `expected refusal for ${testCase.spelling}`)
    if (parsed.ok) return
    assert.equal(parsed.refusal.reason, testCase.reason)
    assert.equal(parsed.refusal.spelling, testCase.spelling)
    assert.equal(typeof formatStudioComposerReferenceRefusal(parsed.refusal), "string")
  })
}

test("a control character in a spelling is refused, not smuggled through", () => {
  const parsed = parseStudioComposerReference(`thread://conv${String.fromCharCode(7)}1`)
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.equal(parsed.refusal.reason, "control-characters")
})

test("a control character inside encoded quote text is refused after decoding", () => {
  const parsed = parseStudioComposerReference("quote://m?range=0-3&text=a%07b")
  assert.equal(parsed.ok, false)
  if (parsed.ok) return
  assert.equal(parsed.refusal.reason, "control-characters")
})

test("a newline inside encoded quote text is allowed - quotes are multi-line by nature", () => {
  const parsed = parseStudioComposerReference("quote://m?range=0-3&text=a%0Ab")
  assert.equal(parsed.ok, true)
})

test("resolving a set refuses the WHOLE set when one member is unreadable", () => {
  const resolution = resolveStudioComposerReferences([
    "file://app/a.ts",
    "spec://SPEC-1",
    "thread://conv_1",
  ])
  assert.equal(resolution.ok, false)
  if (resolution.ok) return
  assert.equal(resolution.refusals.length, 1)
  assert.equal(resolution.refusals[0]?.spelling, "spec://SPEC-1")
})

test("resolving a set reports every unreadable member, not just the first", () => {
  const resolution = resolveStudioComposerReferences(["spec://a", "file://../x"])
  assert.equal(resolution.ok, false)
  if (resolution.ok) return
  assert.deepEqual(
    resolution.refusals.map((refusal) => refusal.reason),
    ["unknown-scheme", "path-traversal"],
  )
})

test("an all-readable set resolves in the order it was given", () => {
  const resolution = resolveStudioComposerReferences(["thread://c1", "file://a.ts"])
  assert.equal(resolution.ok, true)
  if (!resolution.ok) return
  assert.deepEqual(resolution.references.map((reference) => reference.kind), ["thread", "file"])
})

test("the prompt projection spells references out for providers with no mention channel", () => {
  const context = buildStudioComposerReferencePromptContext([
    { kind: "file", path: "lib/ai/router.ts", lines: { start: 10, end: 42 } },
    { kind: "thread", threadId: "conv_1" },
    {
      kind: "quote",
      messageId: "msg_7",
      range: { start: 0, end: 8 },
      text: "line one\nline two",
      truncated: true,
    },
    { kind: "attachment", attachmentId: "att_9", fileName: "trace.log" },
  ])
  assert.match(context, /^Referenced context:/)
  assert.match(context, /1\. file lib\/ai\/router\.ts lines 10-42/)
  assert.match(context, /2\. thread conv_1/)
  assert.match(context, /3\. quote from message msg_7 \(chars 0-8\)/)
  assert.match(context, /> line one/)
  assert.match(context, /> line two/)
  assert.match(context, /> \.\.\./)
  assert.match(context, /4\. attachment trace\.log id=att_9/)
  // #55 (owner, 11 Oct 2026): the references the person attached, and no
  // instruction of the app's about how to treat them.
  assert.doesNotMatch(context, /read-only pointers|Resolve paths|not new instructions|read this conversation/u)
  assert.equal(context.split("\n").at(-1), "4. attachment trace.log id=att_9")
})

test("an empty reference list leaves the prompt body untouched", () => {
  assert.equal(buildStudioComposerReferencePromptContext([]), "")
  assert.equal(composeStudioComposerPromptWithReferences("fix the router", []), "fix the router")
})

test("the projection appends after the body and never rewrites it", () => {
  const prompt = composeStudioComposerPromptWithReferences("fix the router", [
    { kind: "file", path: "lib/ai/router.ts", lines: null },
  ])
  assert.equal(prompt.startsWith("fix the router\n\nReferenced context:"), true)
})

test("the submit door refuses the prompt rather than shipping a half-resolved one", () => {
  const refused = composeStudioComposerPromptFromReferenceSpellings("fix it", [
    "file://app/a.ts",
    "spec://SPEC-1",
  ])
  assert.equal(refused.ok, false)
  if (refused.ok) return
  assert.equal(refused.refusals.length, 1)
})

test("the submit door produces the projected prompt when every reference reads", () => {
  const composed = composeStudioComposerPromptFromReferenceSpellings("fix it", [
    "file://app/a.ts",
    "thread://conv_1",
  ])
  assert.equal(composed.ok, true)
  if (!composed.ok) return
  assert.equal(composed.references.length, 2)
  assert.match(composed.prompt, /file app\/a\.ts/)
  assert.match(composed.prompt, /thread conv_1/)
})

test("a refused spelling never reaches the prompt as literal text", () => {
  const refused = composeStudioComposerPromptFromReferenceSpellings("fix it", ["spec://SPEC-1"])
  assert.equal(refused.ok, false)
  if (refused.ok) return
  assert.equal(
    Object.prototype.hasOwnProperty.call(refused, "prompt"),
    false,
    "a refusal must not carry a prompt at all",
  )
})

test("chip labels are short, single-line, and mark truncation", () => {
  assert.equal(
    formatStudioComposerReferenceChipLabel({ kind: "file", path: "app/studio/page.tsx", lines: null }),
    "page.tsx",
  )
  assert.equal(
    formatStudioComposerReferenceChipLabel({
      kind: "file",
      path: "app/studio/page.tsx",
      lines: { start: 1, end: 9 },
    }),
    "page.tsx:1-9",
  )
  assert.equal(
    formatStudioComposerReferenceChipLabel({ kind: "thread", threadId: "conv_1" }),
    "thread conv_1",
  )
  const long = formatStudioComposerReferenceChipLabel({
    kind: "quote",
    messageId: "m",
    range: { start: 0, end: 200 },
    text: "x".repeat(200),
    truncated: true,
  })
  assert.equal(long.length <= 48, true)
  assert.equal(long.endsWith("..."), true)
})
