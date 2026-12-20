/**
 * Drum 3 on 1.1.72.23 (22 Nov 2026): the window's banner Continue resumed the run
 * on the server, but the conversation never followed the new run (no Stop, the
 * card still "Run interrupted"). The banner now hands the choice to the
 * conversation that shows the run; with none on screen it keeps its own call.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  answerCodevalancheRecoveryContinue,
  CODEVALANCHE_RECOVERY_CONTINUE_EVENT,
  requestCodevalancheConversationRecoveryContinue,
} from "../../app/studio/_components/containers/codevalancheRecoveryContinueBridge.ts"

test("the conversation showing the interrupted run takes the banner's Continue", async () => {
  const target = new EventTarget()
  const asked: string[] = []
  target.addEventListener(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, event =>
    answerCodevalancheRecoveryContinue(event, "run-1", async runId => { asked.push(runId) }))
  const carried = requestCodevalancheConversationRecoveryContinue("run-1", target)
  assert.ok(carried, "a conversation answered")
  assert.equal(await carried, true, "a new run started")
  assert.deepEqual(asked, ["run-1"])
})

test("another run, or no conversation, leaves the banner its own server call", () => {
  const target = new EventTarget()
  target.addEventListener(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, event =>
    answerCodevalancheRecoveryContinue(event, "run-other", async () => {}))
  assert.equal(requestCodevalancheConversationRecoveryContinue("run-1", target), null)
  assert.equal(requestCodevalancheConversationRecoveryContinue("run-1", new EventTarget()), null)
  assert.equal(requestCodevalancheConversationRecoveryContinue("", target), null)
})

test("a choice that did not start, or failed, reports no new run", async () => {
  for (const outcome of [async () => "did_not_start" as const, async () => { throw new Error("x") }]) {
    const target = new EventTarget()
    target.addEventListener(CODEVALANCHE_RECOVERY_CONTINUE_EVENT, event => answerCodevalancheRecoveryContinue(event, "run-1", outcome))
    assert.equal(await requestCodevalancheConversationRecoveryContinue("run-1", target), false)
  }
})

test("the banner asks first and the conversation listens for its own interrupted run", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
  const hook = read("app/studio/_components/containers/useCodevalancheSessionRecovery.ts")
  assert.ok(hook.indexOf("requestCodevalancheConversationRecoveryContinue(shownRunId)") < hook.indexOf("`${RECOVERY_ENDPOINT}/continue`"))
  const chat = read("app/studio/_components/containers/useAgentChatRunRecovery.ts")
  assert.match(chat, /answerCodevalancheRecoveryContinue\(event, shownInterruptedRunId, \(\) => recoveryContinueRef\.current\("continue"\)\)/u)
})
