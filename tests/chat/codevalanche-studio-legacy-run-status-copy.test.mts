import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"

import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"
import {
  isCodevalancheStudioRuntimeWrittenTranscriptEntry,
  retranslateCodevalancheStudioLegacyRunStatusCopy,
  retranslateCodevalancheStudioLegacyRunStatusLine,
} from "../../app/studio/_components/codevalancheStudioLegacyRunStatusCopy.ts"

/**
 * D24, measured on 0.2.6464 (2026-09-04): the stored assistant message for
 * run_314 still reads "Run-ul a esuat: claude_cli_external_agent_failed". The
 * copy fix (ed49698b2) and the CLI failure-code copy only changed what NEW runs
 * write; the renderer printed the persisted bytes verbatim.
 */
const STORED_LINE = "Run-ul a esuat: claude_cli_external_agent_failed"

test("a persisted Romanian failure line renders in the copy the app speaks today", () => {
  const rendered = retranslateCodevalancheStudioLegacyRunStatusLine(STORED_LINE)
  assert.ok(rendered.startsWith("The run failed: "), rendered)
  assert.ok(
    rendered.includes("The Claude CLI ended the run without explaining why."),
    rendered,
  )
  assert.ok(!rendered.includes("claude_cli_external_agent_failed"), rendered)
})

test("a bare failure code persisted under the current prefix is re-worded too", () => {
  assert.equal(
    retranslateCodevalancheStudioLegacyRunStatusLine("The run failed: claude_cli_not_signed_in"),
    "The run failed: Claude isn't signed in, or its sign-in expired. Sign in again under Your AIs, then run this again.",
  )
})

test("a failure code with no copy keeps the code, rather than being replaced by a guess", () => {
  assert.equal(
    retranslateCodevalancheStudioLegacyRunStatusLine("Run-ul a esuat: some_unknown_harness_code"),
    "The run failed: some_unknown_harness_code",
  )
})

test("a failure line that already carries a sentence is left as it was recorded", () => {
  const recorded = "The run failed: The prompt is 8916 tokens, which is more than the window."
  assert.equal(retranslateCodevalancheStudioLegacyRunStatusLine(recorded), recorded)
  const unowned = "Run-ul a esuat: The prompt is 8916 tokens, which is more than the window."
  assert.equal(retranslateCodevalancheStudioLegacyRunStatusLine(unowned), unowned, "D-06-LEGACY: natural-language prose needs proven runtime ownership")
  assert.equal(
    retranslateCodevalancheStudioLegacyRunStatusLine(
      "Run-ul a esuat: The prompt is 8916 tokens, which is more than the window.",
      { runtimeWritten: true },
    ),
    "The run failed: The prompt is 8916 tokens, which is more than the window.",
  )
})

test("every retired run-status sentence has today's sentence", () => {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["Run-ul s-a finalizat.", "The run finished."],
    ["Run-ul a esuat.", "The run failed."],
    ["Run-ul nu a reusit.", "The run did not succeed."],
    ["Run-ul a fost oprit.", "The run was stopped."],
    ["Run-ul a fost oprit fara aplicarea modificarilor.", "The run was stopped without applying the changes."],
    ["Run-ul a fost intrerupt inainte sa produca un raspuns.", "The run was interrupted before it produced an answer."],
    ["Oprirea a fost ceruta inainte ca run-ul sa produca un raspuns.", "Stop was requested before the run produced an answer."],
    ["Run-ul s-a incheiat fara sa produca un raspuns. Incearca din nou.", "The run ended without producing an answer. Try again."],
    ["Modificarile au fost aplicate in proiect.", "The changes were applied to the project."],
    ["Modificarile au fost respinse.", "The changes were rejected."],
    ["Modificarile sunt pregatite pentru verificare.", "The changes are ready for review."],
    [
      "Modificarile sunt pregatite pentru review. Verifica diff-ul, apoi alege Apply sau Reject.",
      "The changes are ready for review. Check the diff, then choose Apply or Reject.",
    ],
  ]
  for (const [stored, current] of pairs) {
    assert.equal(
      retranslateCodevalancheStudioLegacyRunStatusLine(stored, { runtimeWritten: true }),
      current,
      stored,
    )
    // ...and only then. Without declared run provenance the same line is a
    // Romanian sentence somebody may have written, and it is left alone.
    assert.equal(retranslateCodevalancheStudioLegacyRunStatusLine(stored), stored, stored)
  }
})

test("ordinary prose is untouched and a quoted old line inside a fence stays quoted", () => {
  const body = [
    "I added the pause feature to index.html.",
    "",
    "```text",
    STORED_LINE,
    "```",
    "",
    STORED_LINE,
  ].join("\n")
  const rendered = retranslateCodevalancheStudioLegacyRunStatusCopy(body)
  const lines = rendered.split("\n")
  assert.equal(lines[0], "I added the pause feature to index.html.")
  assert.equal(lines[3], STORED_LINE, "the fenced quote is evidence, not copy")
  assert.ok(lines[6]?.startsWith("The run failed: "), rendered)
})

test("a body with nothing to re-render comes back identical", () => {
  const body = "All good.\n\n## Changed files\n- `index.html`"
  assert.equal(retranslateCodevalancheStudioLegacyRunStatusCopy(body), body)
})

test("the settled assistant renderer applies the re-render", () => {
  const rendered = formatAssistantMessageMarkdown(
    ["Nothing changed.", "", STORED_LINE].join("\n"),
    "workspace-alpha",
    { conversationId: "run_314" },
  )
  assert.ok(!rendered.includes("Run-ul a esuat"), rendered)
  assert.ok(rendered.includes("The Claude CLI ended the run without explaining why."), rendered)
})

/**
 * REPAIR PASS 3, must-fix 1 from the pass-2 verdict.
 *
 * Pass 1 wired the retired-SENTENCE table into `formatAssistantMessageMarkdown`
 * for every caller. That turned two green assertions in
 * `tests/codevalanche-workspace-chat-markdown.test.mts` red — the suite whose
 * first test is named "assistant chat markdown preserves full answers without
 * language-specific prose rewriting" — because the app ships a Romanian bundle
 * and an assistant's own "Run-ul a esuat." is byte-identical to the retired
 * status line. The rule below is the repair, pinned from both directions.
 */
test("the default renderer never translates a retired SENTENCE it cannot attribute", () => {
  for (const sentence of ["Run-ul a esuat.", "Run-ul s-a finalizat.", "Modificarile au fost respinse."]) {
    const body = `Am actualizat pagina.\n\n## Status\n${sentence}`
    assert.equal(
      formatAssistantMessageMarkdown(body, "cws_demo"),
      body,
      `${sentence} is prose until a caller proves the runtime wrote it`,
    )
  }
})

test("a retired SENTENCE is re-rendered once the caller declares run provenance", () => {
  const body = "Am actualizat pagina.\n\n## Status\nRun-ul a esuat."
  assert.equal(
    formatAssistantMessageMarkdown(body, "cws_demo", { runtimeWrittenTranscript: true }),
    "Am actualizat pagina.\n\n## Status\nThe run failed.",
  )
})

test("even with provenance, only the runtime's own final section is re-rendered", () => {
  // The model's answer is the first section; the runtime appends its status
  // last. A retired sentence ABOVE that boundary is the model's prose.
  const body = [
    "Run-ul a esuat.",
    "",
    "Asa mi-a raspuns uneltele, deci am reincercat.",
    "",
    "Run-ul s-a finalizat.",
  ].join("\n")
  assert.equal(
    formatAssistantMessageMarkdown(body, "cws_demo", { runtimeWrittenTranscript: true }),
    [
      "Run-ul a esuat.",
      "",
      "Asa mi-a raspuns uneltele, deci am reincercat.",
      "",
      "The run finished.",
    ].join("\n"),
  )
})

test("the bare failure code needs no provenance, because a snake_case code is not prose", () => {
  // D24's measured line. Its tail is a machine identifier, so the shape itself
  // is the provenance and every caller gets the sentence.
  const rendered = formatAssistantMessageMarkdown(STORED_LINE, "cws_demo")
  assert.ok(!rendered.includes("claude_cli_external_agent_failed"), rendered)
  assert.ok(rendered.startsWith("The run failed: "), rendered)
})

test("the transcript passes run provenance from the delivery row, not from the words", () => {
  const panel = readFileSync(
    new URL("../../app/studio/_components/codevalancheStudioChatTranscriptRow.tsx", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n")
  // The transcript asks the named predicate, which is the only place allowed
  // to decide what a persisted transcript row is. An inline widening here is
  // exactly the defect the pass-4 verdict found.
  assert.match(
    panel,
    /import \{ isCodevalancheStudioRuntimeWrittenTranscriptEntry \} from "\.\/codevalancheStudioLegacyRunStatusCopy"/,
  )
  assert.match(
    panel,
    /runtimeWrittenTranscript=\{isCodevalancheStudioRuntimeWrittenTranscriptEntry\(entry\)\}/,
  )
  const timeline = readFileSync(
    new URL("../../app/studio/_components/CodevalancheStudioChatTimeline.tsx", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n")
  assert.match(timeline, /runtimeWrittenTranscript=\{input\.runtimeWrittenTranscript\}/)
  const messageBody = readFileSync(
    new URL("../../app/studio/_components/CodevalancheStudioChatMessageBody.tsx", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n")
  assert.match(messageBody, /runtimeWrittenTranscript: input\.runtimeWrittenTranscript,/)
})

/**
 * REPAIR PASS 5, the must-fix from the pass-4 verdict.
 *
 * Pass 3 gated the retired-SENTENCE re-render on run provenance, and the
 * receipt described that gate as "the persisted-transcript row". The predicate
 * that actually shipped was `entry.kind === "agent" && relatedId.length > 0`,
 * which `lib/codevalanche/workspace/workspaceConversation.ts` satisfies for
 * FOUR entry families. One of them, `assistant:<turnId>`, is built TODAY by
 * `normalizeCodevalancheWorkspaceAssistantConversationBody`: three lines joined
 * with SINGLE newlines, the last one Romanian status copy that is still being
 * written, not retired. Measured on this branch before the repair, by calling
 * the shipped renderer with the flag the live wiring passed for that family:
 *
 *   "Am lucrat pe cererea ta in proiect.
 *    Fisiere atinse: [app/page.tsx](...).
 *    The changes were rejected."          <- two Romanian lines, one English
 *
 * and the same for "Run-ul nu a reusit." and "Modificarile sunt pregatite
 * pentru verificare.", while "Modificarile au fost aplicate." stayed Romanian
 * because that exact string is not in the table. Three of four statuses in one
 * switch flipped language. At 5c0ef1a4d the module does not exist and the body
 * reads uniformly Romanian, so it was new on this branch.
 *
 * The repair is a named predicate, not a wider table: only the persisted
 * transcript row (`message:<id>`, the sole producer of `relatedId:
 * message.runId`) declares provenance.
 */
const LIVE_ASSISTANT_TURN_STATUSES = [
  "Modificarile au fost aplicate.",
  "Modificarile au fost respinse.",
  "Run-ul nu a reusit.",
  "Modificarile sunt pregatite pentru verificare.",
] as const

function buildLiveAssistantTurnBody(status: string): string {
  // Exactly how `normalizeCodevalancheWorkspaceAssistantConversationBody`
  // joins it: single newlines, status last.
  return ["Am lucrat pe cererea ta in proiect.", "Fisiere atinse: app/page.tsx.", status].join("\n")
}

test("provenance is the persisted transcript row, not every agent row with a relatedId", () => {
  // The one family whose `relatedId` IS the runId that wrote the body.
  assert.equal(
    isCodevalancheStudioRuntimeWrittenTranscriptEntry({
      id: "message:msg_9",
      kind: "agent",
      relatedId: "run_314",
    }),
    true,
  )
  // The three families that also pass `kind === "agent" && relatedId.length > 0`
  // and carry a turn id or a run id instead.
  for (const entry of [
    { id: "activity:act_9", kind: "agent", relatedId: "turn_9" },
    { id: "assistant:turn_9", kind: "agent", relatedId: "turn_9" },
    { id: "agent-loop:run_9", kind: "agent", relatedId: "run_9" },
  ]) {
    assert.equal(isCodevalancheStudioRuntimeWrittenTranscriptEntry(entry), false, entry.id)
  }
  // And the rows that were never candidates.
  assert.equal(
    isCodevalancheStudioRuntimeWrittenTranscriptEntry({ id: "message:msg_9", kind: "user", relatedId: "run_1" }),
    false,
  )
  assert.equal(
    isCodevalancheStudioRuntimeWrittenTranscriptEntry({ id: "message:msg_9", kind: "agent", relatedId: null }),
    false,
    "a persisted row with no run behind it proves nothing",
  )
  assert.equal(
    isCodevalancheStudioRuntimeWrittenTranscriptEntry({ id: "readiness:2026", kind: "artifact", relatedId: null }),
    false,
  )
  assert.equal(isCodevalancheStudioRuntimeWrittenTranscriptEntry(null), false)
  assert.equal(isCodevalancheStudioRuntimeWrittenTranscriptEntry(undefined), false)
})

test("a live assistant-turn body is never half Romanian and half English", () => {
  for (const status of LIVE_ASSISTANT_TURN_STATUSES) {
    const body = buildLiveAssistantTurnBody(status)
    const entry = { id: "assistant:turn_9", kind: "agent", relatedId: "turn_9" }
    const rendered = formatAssistantMessageMarkdown(body, "cws_demo", {
      runtimeWrittenTranscript: isCodevalancheStudioRuntimeWrittenTranscriptEntry(entry),
    })
    // The renderer still links the changed file; the STATUS line is what must
    // not change language under a row the runtime writer did not produce.
    const lines = rendered.split("\n")
    assert.equal(lines[0], "Am lucrat pe cererea ta in proiect.", status)
    assert.equal(lines[lines.length - 1], status, status)
  }
})

test("the same status still re-renders under a persisted transcript row", () => {
  // The positive control: change nothing but the delivery row, and the D24
  // repair is back on. Without this the test above would pass on a module that
  // does nothing at all.
  const entry = { id: "message:msg_9", kind: "agent", relatedId: "run_314" }
  const rendered = formatAssistantMessageMarkdown(
    buildLiveAssistantTurnBody("Modificarile au fost respinse."),
    "cws_demo",
    { runtimeWrittenTranscript: isCodevalancheStudioRuntimeWrittenTranscriptEntry(entry) },
  )
  const lines = rendered.split("\n")
  assert.equal(lines[lines.length - 1], "The changes were rejected.")
})

test("the four conversation-entry families the predicate reasons about still look like this", () => {
  // The predicate keys on the entry id, so a rename in the producer must turn
  // this red rather than silently widening or emptying the gate.
  const producer = readFileSync(
    new URL("../../lib/codevalanche/workspace/workspaceConversation.ts", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n")
  // Lane P1 (2026-09-12) split the producer in two halves — a descriptor that
  // carries an entry's identity so a page can be counted and sorted without
  // building it, and the `hydrate` that builds it — so the persisted family's id
  // is now MINTED once into a local and used by both halves. The gate is the
  // same and slightly stronger: one place mints it, and that family is still the
  // one that carries a runId.
  assert.match(
    producer,
    /const id = `message:\$\{message\.id\}`/,
    "the persisted row's id is minted once, for the descriptor and the entry alike",
  )
  assert.match(producer, /relatedId: message\.runId,/, "the persisted row is the family that carries a runId")
  for (const other of ["`activity:${entry.id}`", "`assistant:${turn.id}`", "`agent-loop:${run.id}`"]) {
    assert.ok(producer.includes(other), other)
  }
  // Nothing else may mint a `message:` id, or it would inherit provenance it
  // has not earned.
  assert.equal(producer.split("`message:${message.id}`").length - 1, 1)
  assert.equal(producer.split("id: `message:").length - 1, 0, "no second spelling of the persisted id")
})

test("a run failure stored before the page became Your AIs still reads in the reader's language", async () => {
  const { localizeCodevalancheRunStatusBody, isCodevalancheRunSignInFailureBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  const translator = { locale: "ro", has: () => true, t: (key: string, values?: Record<string, string>) => `[${key}]${values && Object.keys(values).length ? ` ${Object.values(values).join(" ")}` : ""}` } as never
  const stored = "Claude isn't signed in, or its sign-in expired. Sign in again under AI Providers, then run this again."
  assert.equal(localizeCodevalancheRunStatusBody(stored, translator), "[studio.runStatus.failureClaudeSignIn]")
  assert.equal(localizeCodevalancheRunStatusBody(`The run failed: ${stored}`, translator).includes("[studio.runStatus.failureClaudeSignIn]"), true)
  assert.equal(isCodevalancheRunSignInFailureBody(`The run failed: ${stored}`), true, "the sign-in button stays beside an old failure")
  assert.equal(
    localizeCodevalancheRunStatusBody("This connection needs its own API key. Add the key in AI Connections, then try again.", translator),
    "[studio.runStatus.failureConnectionApiKeyRequired]",
  )
  assert.equal(
    isCodevalancheRunSignInFailureBody("The OpenAI API key was not accepted. Check the key under AI Providers, then run this again."),
    false,
    "only sign-in sentences draw the sign-in button",
  )
})

// 10 Nov 2026 (ștacheta S6, 1.1.52): OpenAI answered 429 and the chat said only
// "The run ended without producing an answer". The runtime now writes that the
// provider is limiting requests (transcript.rs `unanswered_failure`), and the
// reader sees it in their language (codevalancheStudioChatTranscriptRow.tsx
// localizeCodevalancheRunStatusBody), never a code.
test("a run the provider rate-limited says so in every locale, without a code", async () => {
  await import("../helpers/codevalancheLocalizationTestBundles.mts")
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES, formatCodevalancheAgentUserFacingError } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const english = CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureRateLimited"]
  const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url), "utf8")
  assert.ok(rust.includes(JSON.stringify(english)), "the runtime writes the same English bytes the Studio recognises")
  const { localizeCodevalancheRunStatusBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  assert.equal(formatCodevalancheAgentUserFacingError("codex_cli_rate_limited"), english)
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const
  const seen = new Set<string>()
  for (const locale of locales) {
    const sentence = createCodevalancheTranslator(locale as never).t("studio.runStatus.failureRateLimited")
    assert.ok(sentence && !sentence.includes("studio.") && !/_[a-z]+_/u.test(sentence) && !/429/u.test(sentence), `${locale}: ${sentence}`)
    if (locale !== "en") assert.notEqual(sentence, english, `${locale} is translated`)
    // The transcript row renders the runtime's English line in the reader's language.
    assert.equal(localizeCodevalancheRunStatusBody(english, createCodevalancheTranslator(locale as never)), sentence, locale)
    seen.add(sentence)
  }
  assert.equal(seen.size, locales.length)
})

// 1.1.67 real-app proof (13 Nov 2026): an agent woken after its background
// command was refused because another agent's turn held the folder, and the
// chat said only "The run ended without producing an answer". The runtime now
// writes why (transcript.rs `FOLDER_BUSY_SENTENCE`), read in every locale.
test("a run another agent kept out of the folder says so in every locale, without a code", async () => {
  await import("../helpers/codevalancheLocalizationTestBundles.mts")
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES, formatCodevalancheAgentUserFacingError } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const { localizeCodevalancheRunStatusBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  const english = CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureFolderBusy"]
  const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url), "utf8")
  assert.ok(rust.includes(JSON.stringify(english)), "the runtime writes the same English bytes the Studio recognises")
  assert.equal(formatCodevalancheAgentUserFacingError("lock_busy"), english)
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const
  const seen = new Set<string>()
  for (const locale of locales) {
    const sentence = createCodevalancheTranslator(locale as never).t("studio.runStatus.failureFolderBusy")
    assert.ok(sentence && !sentence.includes("studio.") && !/lock_busy/u.test(sentence), `${locale}: ${sentence}`)
    if (locale !== "en") assert.notEqual(sentence, english, `${locale} is translated`)
    assert.equal(localizeCodevalancheRunStatusBody(english, createCodevalancheTranslator(locale as never)), sentence, locale)
    seen.add(sentence)
  }
  assert.equal(seen.size, locales.length)
})

// Bug 7 (5 Dec 2026, 1.1.78.2): a run the journal stopped on a record too large
// to keep (five Annotate pictures) said only "The run ended without producing an
// answer". The runtime now writes why (transcript.rs `EVENT_TOO_LARGE_SENTENCE`).
test("a run stopped on a record too large to keep says so in every locale, without a code", async () => {
  await import("../helpers/codevalancheLocalizationTestBundles.mts")
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES, formatCodevalancheAgentUserFacingError } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const { localizeCodevalancheRunStatusBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  const english = CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureRecordTooLarge"]
  const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url), "utf8")
  assert.ok(rust.includes(JSON.stringify(english)), "the runtime writes the same English bytes the Studio recognises")
  assert.equal(formatCodevalancheAgentUserFacingError("durable_writer_event_too_large"), english)
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const
  const seen = new Set<string>()
  for (const locale of locales) {
    const sentence = createCodevalancheTranslator(locale as never).t("studio.runStatus.failureRecordTooLarge")
    assert.ok(sentence && !sentence.includes("studio.") && !/durable_writer/u.test(sentence), `${locale}: ${sentence}`)
    if (locale !== "en") assert.notEqual(sentence, english, `${locale} is translated`)
    assert.equal(localizeCodevalancheRunStatusBody(english, createCodevalancheTranslator(locale as never)), sentence, locale)
    seen.add(sentence)
  }
  assert.equal(seen.size, locales.length)
})

// Drum zi 28 Nov 2026: a Claude turn that ended on a spent plan window said only
// "The run ended without producing an answer", and the person tried again into
// the same limit. The runtime now writes that the usage limit is reached
// (transcript.rs `USAGE_LIMIT_SENTENCE`), read in every locale.
test("a Claude turn on a spent plan window says the limit is reached in every locale", async () => {
  await import("../helpers/codevalancheLocalizationTestBundles.mts")
  const { CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES } = await import("../../lib/agent/codevalancheAgentErrorPresentation.ts")
  const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
  const { localizeCodevalancheRunStatusBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
  const english = CODEVALANCHE_AGENT_FAILURE_CLASS_SENTENCES["studio.runStatus.failureUsageLimit"]
  const rust = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url), "utf8")
  assert.ok(rust.includes(JSON.stringify(english)), "the runtime writes the same English bytes the Studio recognises")
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const
  const seen = new Set<string>()
  for (const locale of locales) {
    const sentence = createCodevalancheTranslator(locale as never).t("studio.runStatus.failureUsageLimit")
    assert.ok(sentence && !sentence.includes("studio."), `${locale}: ${sentence}`)
    if (locale !== "en") assert.notEqual(sentence, english, `${locale} is translated`)
    assert.equal(localizeCodevalancheRunStatusBody(english, createCodevalancheTranslator(locale as never)), sentence, locale)
    seen.add(sentence)
  }
  assert.equal(seen.size, locales.length)
})
