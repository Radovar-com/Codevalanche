import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripRustComments, readRustConstant } from "../../scripts/contracts/wire-constant-readers.mjs"
import { isCodevalancheDesktopPluginEntryId as entryId } from "../../lib/desktop/codevalancheDesktopPluginRegistryModel.ts"
import { readTurnProof } from "../../app/studio/_components/agentTurnJournalClient.ts"
import { redactSecretLikePlainText } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const rust = file => stripRustComments(read("desktop/native/rust/codevalanche-" + file + ".rs"))
const workspace = file => rust("agent-runtime/src/workspace/" + file)

test("queued display and references trim the same whitespace at dispatch and admission", () => {
  const admission = workspace("queue")
  const dispatch = workspace("queue_dispatch")
  assert.match(admission, /map\(crate::projection::js_trim\)\.filter\(\|s\|!s\.is_empty\(\)\)\.unwrap_or\(body\)/u)
  assert.match(admission, /let trimmed=crate::projection::js_trim\(body\)/u)
  assert.match(admission, /let expected=match reference_prompt\(body,&row\["references"\]\)/u)
  assert.match(dispatch, /queue::reference_prompt\(body, &payload\["references"\]\)/u)
  assert.match(dispatch, /\.map\(crate::projection::js_trim\)/u)
})

test("every audio or video extension in chat has a native response of the same kind", () => {
  const media = read("app/studio/_components/CodevalancheStudioChatMessageBody.tsx")
  const native = rust("conversations/src/attachments/produced")
  const patterns = [...media.matchAll(/if \(mediaUrl && \/\\\.\(\?:([\w|]+)\)\$\/iu\.test\(workspacePath\)\)/gu)]
  assert.equal(patterns.length, 2)
  const kinds = new Map()
  for (const [, extensions, kind] of native.matchAll(/((?:"\w+"(?: \| )?)+) => "(audio|video)\//gu)) {
    for (const [, extension] of extensions.matchAll(/"(\w+)"/gu)) kinds.set(extension, kind)
  }
  for (const [, pattern] of patterns) {
    const kind = pattern.includes("mp3") ? "audio" : "video"
    for (const extension of pattern.split("|")) assert.equal(kinds.get(extension), kind, extension)
  }
  assert.ok(patterns.some(match => match[1].split("|").includes("flac")))
})

test("a server label outside the registry alphabet keeps a readable entry id", () => {
  const base = "ai-connections/src/services/"
  const source = rust(base + "import")
  assert.match(source, /if registry::valid_id\(&id\) \{\s*id\s*\} else \{\s*format!\("\{prefix\}name-\{\}", &hash\(name\)\[\.\.16\]\)/u)
  assert.match(source, /row\["id"\] = server_id\(&format!\("mcp:\{source\}:"\), name\)/u)
  const registry = rust(base + "registry")
  const max = Number(/rest\.len\(\) <= (\d+)/u.exec(registry)?.[1])
  assert.equal(max, 200)
  assert.equal(entryId("mcp:" + "a".repeat(max)), true)
  assert.equal(entryId("mcp:" + "a".repeat(max + 1)), false)
  assert.equal(entryId("mcp:local:name-" + "0".repeat(16)), true)
  for (const name of ["c++", "a(b)", "研究"]) assert.equal(entryId("mcp:local:" + name), false)
})

test("the turn proof accepts ordinary titles and rejects every direction override used by the engine", async t => {
  const source = workspace("turns/proof").match(/fn shown_title[^]*?\n\}/u)?.[0] ?? ""
  const groups = [...source.matchAll(/'\\u\{([a-f0-9]+)\}'\.\.='\\u\{([a-f0-9]+)\}'/gu)]
  assert.deepEqual(groups.map(match => match.slice(1)), [["202a", "202e"], ["2066", "2069"]])
  const item = { kind: "removed", path: "tests/test.js", line: 1, name: "בדיקה" }
  const proof = { current: true, modifiedMs: 1, createdAtMs: 1, updatedAtMs: 1, removed: [], disabled: [], details: [item] }
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, runId: "r", workspaceId: "w", proof }))
  const attempt = () => readTurnProof("w", "c", "r", new AbortController().signal)
  assert.deepEqual(await attempt(), proof)
  for (const [, start, end] of groups) {
    for (let cp = parseInt(start, 16); cp <= parseInt(end, 16); cp++) {
      item.name = "a" + String.fromCodePoint(cp) + "b"
      assert.equal(await attempt(), null)
    }
  }
})

test("long prose containing a label stays readable with the native assignment budget", () => {
  const source = rust("agent-process/src/redaction")
  assert.ok(readRustConstant(source, "ASSIGNMENT_STEPS").value >= 16_000_000)
  assert.match(source, /\.backtrack_limit\(ASSIGNMENT_STEPS\)/u)
  const text = "Refresh the token first. " + "Plain prose. ".repeat(32_000)
  assert.equal(redactSecretLikePlainText(text, { policy: "provider" }) === text, true)
})

test("the goal client reports a changed goal only on the native conflict status", async () => {
  registerRepositoryImportResolution()
  const { postAgentChatConversationGoalAction: submit } = await import("../../app/studio/_components/containers/agentChatGoals.ts")
  const source = rust("conversations/src/goals/mod")
  const conflict = Number(/fn completion\([^]*?Error::new\((\d+),/u.exec(source)?.[1])
  assert.equal(conflict, 409)
  for (const status of [conflict, 400, 503]) {
    const result = await submit({ workspaceId: "w", conversationId: "c", action: {
      action: "complete_goal", goalId: "g", expectedUpdatedAt: "old", summary: "done",
      objectiveAchieved: true, noRequiredWorkRemaining: true, evidenceReviewed: true,
    }, fetchImpl: async () => Response.json({ ok: false, error: "changed" }, { status }) })
    assert.equal(result.ok, false)
    assert.equal(result.conflict, status === conflict)
    assert.equal(result.ambiguous, status >= 500)
  }
})
