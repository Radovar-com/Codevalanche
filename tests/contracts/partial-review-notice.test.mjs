import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { bindStudioFeedbackToastListener, showStudioFeedbackToast } from "../../app/_components/studioFeedbackToast.ts"
import * as reviews from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"

const source = readFileSync("app/studio/_components/containers/useAgentChatAiReview.ts", "utf8").replaceAll("\r", "")
const prefix = source.indexOf("function showPartialReviewNotice()")
const hook = source.indexOf("export function useAgentChatAiReviewLedger(")
const end = source.indexOf("type ReviewActionPorts =", hook)
const code = source.slice(prefix < 0 ? hook : prefix, end).replace("export function", "function")

for (const mode of ["mixed", "clean", "abandoned"]) {
  test("review notice follows the applied ledger only, " + mode, async t => {
    const notices = []
    t.after(bindStudioFeedbackToastListener(input => notices.push({ ...input })))
    const row = { runId: "r", path: "path", decision: "accepted" }
    const decisions = mode === "clean" ? [row] : [null, row]
    let cleanup
    const render = runInNewContext(stripTypeScriptTypes(code + "\nuseAgentChatAiReviewLedger"), {
      showStudioFeedbackToast,
      studioT: key => key,
      useEffect: effect => { cleanup = effect() },
      mergeCodevalancheStudioAiReviewDecisionState: reviews.mergeCodevalancheStudioAiReviewDecisionState,
      loadCodevalancheStudioAiReviewLedger: input => reviews.loadCodevalancheStudioAiReviewLedger({
        ...input, fetchImpl: async () => Response.json({ ok: true, decisions }),
      }),
    })
    let applied = {}
    const ref = current => ({ current })
    render({ selectedWorkspace: { id: "w" } }, {
      aiReviewDecisionsRef: ref({}), aiReviewConfirmedDecisionsRef: ref({}), aiReviewDecisionGenerationRef: ref(0),
      aiReviewCommentGenerationRef: ref(0), aiReviewDecisionRequestVersionRef: ref(new Map()),
      setAiReviewDecisions: rows => { applied = rows }, setAiReviewComments: () => {},
    })
    if (mode === "abandoned") cleanup()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(Object.values(applied), mode === "abandoned" ? [] : ["accepted"])
    assert.deepEqual(notices, mode === "mixed" ? [{ kind: "notice", message: "studio.review.invalid.decisionsResponse" }] : [])
    cleanup()
  })
}
