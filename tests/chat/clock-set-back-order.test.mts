/** 26 Dec 2026: with the clock set back, a message just sent was drawn above the whole conversation. */
import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { projectCodevalancheStudioConversationTurns } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")

const at = (time: string) => `2026-12-26T${time}Z`
const server = (role: "user" | "assistant", run: string, time: string) =>
  ({ id: `message:desktop-run-${role}:${run}`, kind: role === "user" ? "user" as const : "agent" as const, title: "", body: `${role} ${run}`, createdAt: at(time), relatedId: run, status: "success" as const })
const local = (role: "user" | "assistant", id: string, time: string, runId: string | null) =>
  ({ id, role, title: "", body: `${role} now`, createdAt: at(time), modelId: "m", runId, status: role === "assistant" ? "thinking" as const : undefined })
const order = (serverEntries: ReturnType<typeof server>[], localEntries: ReturnType<typeof local>[], now: string) =>
  projectCodevalancheStudioConversationTurns({ serverEntries, localEntries, now: at(now) }).map(turn => turn.body)
const before = [server("user", "one", "13:00:00.000"), server("assistant", "one", "13:00:05.000")]
const sent = [local("user", "draft", "10:00:00.000", null), local("assistant", "live", "10:00:00.000", null)]

test("a message sent after the clock went back is drawn under the conversation", () => {
  assert.deepEqual(order(before, sent, "10:00:02.000"), ["user one", "assistant one", "user now", "assistant now"])
})

test("it stands under a turn this window has not read back yet", () => {
  const own = [local("user", "desktop-run-user:mine", "13:01:00.000", "mine"), local("assistant", "mine", "13:01:00.000", "mine")]
    .map(entry => ({ ...entry, body: entry.role + " mine", status: undefined }))
  assert.deepEqual(order(before, [...own, ...sent], "10:00:02.000"),
    ["user one", "assistant one", "user mine", "assistant mine", "user now", "assistant now"])
})

test("it keeps its place when its saved copy arrives", () => {
  const saved = [...before, server("user", "two", "13:00:05.002")]
  const live = [local("user", "desktop-run-user:two", "10:00:00.000", "two"), local("assistant", "live", "10:00:00.000", "two")]
  assert.deepEqual(order(saved, live, "10:00:03.000"), ["user one", "assistant one", "user two", "assistant now"])
})

test("while the clock is right an unsent message stays where it was written", () => {
  const later = [...before, server("user", "two", "13:10:00.000")]
  assert.deepEqual(order(later, [local("user", "unsent", "13:05:00.000", null)], "13:20:00.000"),
    ["user one", "assistant one", "user now", "user two"])
})
