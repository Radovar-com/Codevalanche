import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as model from "../app/studio/_components/codevalancheStudioActivityConversationModel.ts"

type Snapshot = Parameters<typeof model.collectCodevalancheActivitySources>[0][number]
const snapshot = (steps: unknown[], narration: unknown[] = []) => ({ steps, narration }) as unknown as Snapshot

test("pull request links are read from the conversation's own words, newest first, each once", () => {
  const refs = model.extractCodevalancheActivityPullRequestRefs([
    "Opened https://github.com/Example-Org/Creator/pull/25 for review.",
    "See https://github.com/example-org/creator/pull/25 and https://github.com/Example-Org/site/pull/19.",
    "Not a PR: https://github.com/Example-Org/Creator/issues/3, https://github.com/x/y/pull/0, https://gitlab.com/a/b/pull/4",
    "Repo with suffix https://github.com/owner/tool.git/pull/7",
  ])
  assert.deepEqual(refs.map((ref) => ref.key), ["owner/tool#7", "example-org/site#19", "example-org/creator#25"])
  assert.equal(refs[2]!.url, "https://github.com/example-org/creator/pull/25", "the most recent spelling is kept")
  assert.equal(refs[0]!.repository, "tool")
  assert.deepEqual(model.extractCodevalancheActivityPullRequestRefs([]), [])
})

test("run texts include visible command output and narration, never hidden output", () => {
  assert.deepEqual(model.collectCodevalancheActivityRunTexts(null), [])
  const texts = model.collectCodevalancheActivityRunTexts(snapshot([
    { kind: "command", label: "gh pr create", output: { lines: ["https://github.com/a/b/pull/1"] } },
    { kind: "command", label: "secret", outputHidden: true, output: { lines: ["https://github.com/a/b/pull/2"] } },
  ], [{ kind: "message", text: "Done: https://github.com/a/b/pull/3" }, { kind: "thinking", text: "https://github.com/a/b/pull/4" }]))
  assert.deepEqual(model.extractCodevalancheActivityPullRequestRefs(texts).map((ref) => ref.number), [3, 1])
})

test("sources list read and edited files and fetched pages, most recent first, each once", () => {
  const sources = model.collectCodevalancheActivitySources([
    snapshot([
      { kind: "file_read", label: "app/a.ts, lib/b.ts" },
      { kind: "web", label: "https://docs.example.com/guide" },
      { kind: "web", label: "javascript:alert(1)" },
      { kind: "command", label: "npm test" },
    ]),
    null,
    snapshot([{ kind: "file_edit", label: "app/a.ts" }, { kind: "web", label: "https://example.com/" }]),
  ])
  assert.deepEqual(sources.map((source) => source.key), [
    "link:https://example.com/", "file:app/a.ts", "link:https://docs.example.com/guide", "file:lib/b.ts",
  ])
  assert.deepEqual(sources[0], { kind: "link", key: "link:https://example.com/", url: "https://example.com/", label: "example.com" })
  assert.equal(model.codevalancheActivityFileName("app\\studio/x.tsx"), "x.tsx")
})

test("the activity panel reads the conversation entry fields declared by the run resolver", () => {
  const panel = readFileSync(new URL("../app/studio/_components/CodevalancheStudioActivityConversationSections.tsx", import.meta.url), "utf8")
  assert.match(panel, /entries: readonly \(Parameters<typeof resolveCodevalancheActivityConversationRuns>\[0\]\[number\] & \{ body: string \}\)\[\]/)
})

test("answer entries name their runs once, in conversation order", () => {
  assert.deepEqual(model.resolveCodevalancheActivityConversationRuns([
    { id: "m1", kind: "user", relatedId: null },
    { id: "m2", kind: "agent", relatedId: "agent-loop:run-1" },
    { id: "agent-loop:run-2", kind: "agent", relatedId: null },
    { id: "m4", kind: "agent", relatedId: "agent-loop:run-1" },
  ]), [{ runId: "run-1", messageId: "m2" }, { runId: "run-2", messageId: "agent-loop:run-2" }])
})

test("subagent summary counts states and keeps at most three provider icons", () => {
  const agent = (source: string, status: string) => ({ source, status }) as never
  const summary = model.summarizeCodevalancheActivitySubagents([
    { runId: "r1", subagents: [agent("claude_cli", "finished"), agent("codex", "finished"), agent("codex", "failed")] },
    { runId: "r2", subagents: [agent("gemini_cli", "working"), agent("zcode", "stopped")] },
    { runId: "r3", subagents: [] },
  ])
  assert.deepEqual(summary, { done: 2, running: 1, failed: 1, stopped: 1, drivers: ["anthropic-cli", "codex", "gemini"], latestRunId: "r2" })
})
