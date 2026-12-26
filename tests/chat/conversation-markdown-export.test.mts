/**
 * f51 v2: "Export as Markdown" writes every message in order and, under each
 * agent answer, the steps that run took and the files it changed.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import {
  buildCodevalancheConversationMarkdown,
  codevalancheConversationMarkdownFileName,
  readCodevalancheConversationMarkdown,
} from "../../app/studio/_components/codevalancheConversationMarkdownExport.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

// The transfer sentences live in the Studio bundles; read them as the app does.
const transferBundles = new Map(await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map(async (locale) => [locale, (await loadCodevalancheLocaleBundle(locale))!.messages] as const)))
const conversationTransferMessages = (locale: string) => transferBundles.get(locale as never) as Readonly<Record<string, unknown>>

const WORDS = { you: "You", agent: "Agent", steps: "Steps", stepsFailed: "The steps could not be loaded.", changedFiles: "Files changed" }

test("the Markdown export derives report fields from the Workspace entry", () => {
  const source = fs.readFileSync(new URL("../../app/studio/_components/codevalancheConversationMarkdownExport.ts", import.meta.url), "utf8")
  assert.match(source, /import type \{ CodevalancheWorkspaceConversationEntry \} from .*workspace\/schemas\/delivery\.ts/)
  assert.match(source, /type CodevalancheConversationMarkdownEntry = Readonly<Pick<\s*CodevalancheWorkspaceConversationEntry,\s*"title" \| "body" \| "createdAt" \| "relatedId"\s*>>/)
  assert.match(source, /readonly changedPaths\?: Readonly<CodevalancheWorkspaceConversationEntry\["changedPaths"\]>/)
  assert.match(source, /export type \{ CodevalancheConversationMarkdownEntry \}/)
})

test("the Markdown reader takes its presentation fields from the formatter", () => {
  const source = fs.readFileSync(new URL("../../app/studio/_components/codevalancheConversationMarkdownExport.ts", import.meta.url), "utf8")
  assert.match(source, /readCodevalancheConversationMarkdown\(input: Pick<Parameters<typeof buildCodevalancheConversationMarkdown>\[0\], "title" \| "words">/)
})

function step(id: string, kind: string, label: string, status: string, extra: Record<string, unknown> = {}) {
  return { id, kind, fileAction: null, label, toolName: null, status, startedAt: null, durationMs: null, exitCode: null, output: null, outputHidden: false, ...extra }
}

const STEPS = {
  format: "codevalanche.agent_run_steps.v1",
  runId: "run-1",
  steps: [
    step("a", "command", "npm test", "done", { description: "Run the tests" }),
    step("b", "file_edit", "src/app.ts", "done"),
    step("c", "command", "npm run build", "failed", { exitCode: 2 }),
  ],
  totalStepCount: 3,
  omittedStepCount: 0,
  settled: true,
}

test("f51 v2: messages in order, each agent answer followed by its steps and changed files", () => {
  const text = buildCodevalancheConversationMarkdown({
    title: "Fix the build",
    entries: [
      { kind: "system", title: "x", body: "hidden", createdAt: "2026-11-21T05:00:00Z", relatedId: null },
      { kind: "user", title: "You", body: "Please fix the build", createdAt: "2026-11-21T05:01:00Z", relatedId: null },
      { kind: "agent", title: "Agent", body: "Fixed it.", createdAt: "2026-11-21T05:02:00Z", relatedId: "run-1", changedPaths: ["src/app.ts", "src/app.ts"] },
    ],
    stepsByRun: new Map([["run-1", STEPS as never]]),
    words: WORDS,
  })
  assert.equal(text, [
    "# Fix the build",
    "",
    "## You · 2026-11-21T05:01:00Z",
    "",
    "Please fix the build",
    "",
    "## Agent · 2026-11-21T05:02:00Z",
    "",
    "Fixed it.",
    "",
    "### Steps",
    "",
    "- ✓ Run the tests: `npm test`",
    "- ✓ `src/app.ts`",
    "- ✗ `npm run build` (exit 2)",
    "",
    "### Files changed",
    "",
    "- `src/app.ts`",
    "",
  ].join("\n"))
})

test("f51 v2: the report and each run's steps are read through the app's own routes", async () => {
  const asked: string[] = []
  const fetchImpl = async (url: string) => {
    asked.push(url)
    if (url.includes("/report")) {
      return new Response(JSON.stringify({ ok: true, report: { entries: [
        { kind: "user", title: "You", body: "hi", createdAt: "2026-11-21T05:01:00Z", relatedId: null, changedPaths: [] },
        { kind: "agent", title: "Agent", body: "hello", createdAt: "2026-11-21T05:02:00Z", relatedId: "run-1", changedPaths: [] },
      ] } }))
    }
    return new Response(JSON.stringify({ ok: true, steps: STEPS }))
  }
  const text = await readCodevalancheConversationMarkdown({ workspaceId: "w 1", conversationId: "c", title: "T", words: WORDS, fetchImpl })
  assert.deepEqual(asked, ["/api/codevalanche/workspaces/w%201/conversations/c/report?entries=all", "/api/codevalanche-desktop/agent/runs/run-1/steps"])
  assert.match(text, /## Agent · 2026-11-21T05:02:00Z\n\nhello\n\n### Steps/u)
  await assert.rejects(
    readCodevalancheConversationMarkdown({ workspaceId: "w", conversationId: "c", title: "T", words: WORDS, fetchImpl: async () => new Response("{}", { status: 500 }) }),
    /conversation_markdown_failed/u,
  )
})

test("Markdown keeps legacy report entries without requiring the full Workspace schema", async () => {
  const asked: string[] = []
  const at = "2026-11-21T05:01:00Z"
  const fetchImpl = async (url: string) => {
    asked.push(url)
    return Response.json({ ok: true, report: { entries: [
      { kind: "user", body: "Old question", createdAt: at },
      { kind: "future_event", body: "Unrecognized event", createdAt: at },
      { kind: "agent", body: "Old answer", createdAt: at, relatedId: 7, changedPaths: [null, "src/answer.ts"] },
    ] } })
  }
  const text = await readCodevalancheConversationMarkdown({ workspaceId: "w", conversationId: "c", title: "Legacy", words: WORDS, fetchImpl })
  assert.deepEqual(asked, ["/api/codevalanche/workspaces/w/conversations/c/report?entries=all"])
  assert.match(text, /## You · .*\n\nOld question/u)
  assert.match(text, /## Agent · .*\n\nOld answer\n\n### Files changed\n\n- `src\/answer\.ts`/u)
  assert.doesNotMatch(text, /Unrecognized event/u)
})

test("f51 v2: the file is named after the conversation, safely, and the menu offers it in every language", () => {
  assert.equal(codevalancheConversationMarkdownFileName('Fix: "build" / CI?'), "Fix build CI.md")
  assert.equal(codevalancheConversationMarkdownFileName("  ...  "), "codevalanche-conversation.md")
  assert.equal(conversationTransferMessages("en")["studio.transfer.exportMarkdown"], "Export as Markdown")
  assert.equal(conversationTransferMessages("ro")["studio.transfer.exportMarkdown"], "Exportă ca Markdown")
  for (const locale of ["ar", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] as const) {
    assert.ok(conversationTransferMessages(locale)["studio.transfer.agent"], locale)
  }
  const menu = fs.readFileSync("app/studio/_components/CodevalancheConversationMenuGroups.tsx", "utf8")
  // One Share group serves the ⋯ menu and the right-click alike.
  assert.equal(menu.match(/downloadConversationMarkdown\(workspaceId, conversation\.id, conversation\.title\)/gu)?.length, 1)
  const both = fs.readFileSync("app/studio/_components/CodevalancheConversationOptionsMenu.tsx", "utf8")
  for (const kind of ["dropdown", "context"]) assert.ok(both.includes(`<CodevalancheConversationShareGroup kind="${kind}"`), kind)
})

test("SOL-24n: a Coordinator correction in an agent's report is headed as the Coordinator's, not the agent's or yours", () => {
  const text = buildCodevalancheConversationMarkdown({
    title: "Card payment",
    entries: [
      { kind: "user", title: "", body: "Do the task", createdAt: "2026-11-24T10:00:00Z", relatedId: null },
      { kind: "user", title: "", body: "Correction: keep the old event name.", createdAt: "2026-11-24T10:01:00Z", relatedId: "run-1", from: "coordinator" },
    ],
    stepsByRun: new Map(),
    words: { ...WORDS, coordinator: "From Coordinator" },
  })
  assert.match(text, /## From Coordinator · 2026-11-24T10:01:00Z\n\nCorrection: keep the old event name\./u)
  assert.match(text, /## You · 2026-11-24T10:00:00Z/u)
  assert.equal(conversationTransferMessages("ro")["studio.transfer.coordinator"], "De la Coordonator")
})

test("the Markdown file holds no key that was written in the conversation (V14)", () => {
  const secret = "aB3xQ9mK2pL7vR4t".repeat(5)
  const label = "PRIVATE KEY"
  const file = `-----BEGIN ${label}-----\n${secret}\n-----END ${label}-----`
  const text = buildCodevalancheConversationMarkdown({
    title: `Use xai-${secret}`,
    entries: [
      { kind: "user", title: "", body: `Use xai-${secret} to deploy\n${file}\nthanks`, createdAt: "2026-01-01T00:00:00.000Z", relatedId: null },
      { kind: "agent", title: "", body: `Saved MY_API_KEY=${secret}\nand token = getToken()`, createdAt: "2026-01-01T00:00:01.000Z", relatedId: "run" },
    ],
    stepsByRun: new Map([["run", { ...STEPS, omittedStepCount: 0, steps: [step("1", "command", `curl -H key:sk-${secret} example.test`, "done")] } as never]]),
    words: WORDS,
  })
  assert.ok(!text.includes(secret.slice(0, 8)), text)
  for (const kept of ["to deploy", "thanks", "Saved MY_API_KEY=", "and token = getToken()", "example.test"]) assert.ok(text.includes(kept), text)
  assert.ok(!codevalancheConversationMarkdownFileName(`Use xai-${secret}`).includes(secret.slice(0, 8)))
})

/** The report as the engine answers it: the newest 80 entries, unless every one is asked for. */
function longConversation(entries: readonly Record<string, unknown>[], steps: (runId: string) => Response) {
  return async (url: string) => {
    const run = /\/agent\/runs\/([^/]+)\/steps$/u.exec(url)
    if (run) return steps(decodeURIComponent(run[1]))
    const all = new URL(url, "http://app").searchParams.get("entries") === "all"
    return Response.json({ ok: true, report: {
      entries: all ? entries : entries.slice(-80), entryTotal: entries.length, entryLimit: all ? null : 80, entriesTruncated: !all && entries.length > 80,
    } })
  }
}

test("the file holds every message of a long conversation, first to last, repeated ones too", async () => {
  for (const total of [79, 80, 81, 121, 205]) {
    const entries = Array.from({ length: total }, (_, index) => ({
      kind: index % 2 ? "agent" : "user", title: "", body: index % 50 === 7 ? "Same words" : `M${index + 1}`,
      createdAt: `2026-11-21T05:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}Z`, relatedId: null,
    }))
    const withEvent = [...entries.slice(0, 3), { kind: "event", title: "", body: "not a message", createdAt: "x" }, ...entries.slice(3)]
    const text = await readCodevalancheConversationMarkdown({ workspaceId: "w", conversationId: "c", title: "Long", words: WORDS, fetchImpl: longConversation(withEvent, () => Response.json({ ok: false }, { status: 404 })) })
    const written = [...text.matchAll(/^## (You|Agent) · (.+)\n\n(.+)$/gmu)].map(([, who, at, body]) => [who, at, body])
    assert.deepEqual(written, entries.map(entry => [entry.kind === "user" ? "You" : "Agent", entry.createdAt, entry.body]), `${total} messages`)
  }
})

test("a report that is not whole makes no file", async () => {
  await assert.rejects(readCodevalancheConversationMarkdown({
    workspaceId: "w", conversationId: "c", title: "T", words: WORDS,
    fetchImpl: async () => Response.json({ ok: true, report: { entries: [{ kind: "user", body: "last", createdAt: "x" }], entryTotal: 2, entriesTruncated: true } }),
  }), /conversation_markdown_failed/u)
})

test("every turn's steps are read, and the file says so where they could not be", async () => {
  const entries = Array.from({ length: 230 }, (_, index) => ({ kind: "agent", title: "", body: `Answer ${index}`, createdAt: "2026-11-21T05:00:00Z", relatedId: `run-${index}` }))
  const text = await readCodevalancheConversationMarkdown({ workspaceId: "w", conversationId: "c", title: "T", words: WORDS, fetchImpl: longConversation(entries, runId =>
    runId === "run-3" ? Response.json({ ok: false, error: "busy" }, { status: 503 }) : Response.json({ ok: true, steps: { ...STEPS, runId } })) })
  assert.equal(text.match(/Run the tests: `npm test`/gu)?.length, 229)
  assert.match(text, /Answer 3\n\n### Steps\n\nThe steps could not be loaded\.\n\n## Agent/u)
  assert.equal(text.match(/The steps could not be loaded/gu)?.length, 1)
})

test("a message keeps its blank lines and its first line's indent", () => {
  const body = "    indented\n\n```\none\n\n\n\ntwo\n```"
  const text = buildCodevalancheConversationMarkdown({ title: "T", entries: [{ kind: "user", title: "", body: `\n${body}\n\n`, createdAt: "x", relatedId: null }], stepsByRun: new Map(), words: WORDS })
  assert.equal(text, `# T\n\n## You · x\n\n${body}\n`)
})
