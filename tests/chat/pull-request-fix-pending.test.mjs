import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {registerHooks, stripTypeScriptTypes} from "node:module"
import test from "node:test"

// Exercise the real panel action and pending inbox. No browser, account or pull request required.
const ui = new URL("../../app/studio/_components/",import.meta.url)
const delivery = new URL("codevalancheStudioPullRequestFixDelivery.ts",ui)
const ports = "data:text/javascript," + encodeURIComponent(`
  export const stops = new Map()
  export function readAgentChatPersonStops(key) { return stops.get(key) ?? 0 }
`)
const hooks = registerHooks({ resolve(id, ctx, next) {
  return next(ctx.parentURL === delivery.href && id.endsWith("/agentChatReturnedFollowUp.ts") ? ports : id,ctx)
} })
const api = await import(delivery.href).finally(() => hooks.deregister())
const { stops } = await import(ports)
const read = file => readFileSync(new URL(file,ui),"utf8")
const source = read("CodevalancheStudioGitPullRequestsPanel.tsx")
const action = source.slice(source.indexOf("  const askAgentToResolve = useCallback("),source.indexOf("  const readReviewedStagedChanges = useCallback("))
const click = Function("bindings", "const { detail, workspaceId, input, watch, deliverPullRequestFixToConversation, router, buildStudioConversationHref, setWatchError, setResolution, readCodevalancheStudioPullRequestFixInput, buildCodevalancheStudioActivityPullRequestFixPrompt, studioT, useCallback, mayLeaveStudioConversation } = bindings\n"
  + stripTypeScriptTypes(action) + "\naskAgentToResolve()")
const busy = "studio.queue.conversationBusy"

function panel() {
  let error = null, resolution = null
  const paths = []
  const fields = {
    workspaceId: "w", input: { conversationId: "a" }, detail: { number: 7, headSha: "abc" },
    router: { push: path => paths.push(path) }, buildStudioConversationHref: (w,c) => w + ":" + c,
    buildCodevalancheStudioActivityPullRequestFixPrompt: detail => "Fix " + detail.number,
    readCodevalancheStudioPullRequestFixInput: detail => detail,
    deliverPullRequestFixToConversation: request => api.deliverPullRequestFixToConversation({ ...request, dispatchEvent() {} }),
    setWatchError(update) { error = typeof update === "function" ? update(error) : update },
    setResolution(update) { resolution = typeof update === "function" ? update(resolution) : update },
    studioT: id => id, useCallback: fn => fn, mayLeaveStudioConversation: () => true,
  }
  return { paths, fields, click: () => click(fields), error: () => error, resolution: () => resolution }
}
test.beforeEach(() => { api.clearPendingPullRequestFixes(); stops.clear() })

test("taking a pending Fix clears its busy notice without promising submission or enqueuing twice", () => {
  const view = panel()
  view.click()
  view.fields.detail.number = 8
  view.click()
  view.click()
  assert.equal(view.error(),busy)
  assert.deepEqual(view.paths,["w:a"])
  assert.equal(api.consumePendingPullRequestFix("w","a").prompt,"Fix 7")
  assert.equal(api.consumePendingPullRequestFix("w","a"),null)
  assert.equal(view.error(),null)
  assert.equal(view.resolution(),null)
})

test("an expired Fix clears the matching notice and keeps a later request independent", () => {
  const view = panel()
  view.click()
  view.click()
  assert.equal(view.error(),busy)
  stops.set("w:a",1)
  assert.equal(api.peekPendingPullRequestFix("w","a"),null)
  assert.equal(view.error(),null)
  assert.equal(view.resolution(),null)
  view.fields.detail.number = 9
  view.click()
  assert.equal(api.consumePendingPullRequestFix("w","a").prompt,"Fix 9")
})

test("late release cannot clear a newer conversation notice or a different watch error", () => {
  const view = panel()
  view.click()
  view.click()
  view.fields.watch = { conversationId: "b" }
  view.click()
  view.click()
  assert.equal(view.error(),busy)
  api.consumePendingPullRequestFix("w","a")
  assert.equal(view.error(),busy)
  view.fields.setWatchError("unrelated")
  api.consumePendingPullRequestFix("w","b")
  assert.equal(view.error(),"unrelated")
  view.click()
  view.click()
  assert.equal(view.error(),"unrelated")
  api.clearPendingPullRequestFixes()
  assert.equal(view.error(),"unrelated")
})

test("two panels waiting for one conversation are released together only by that conversation", () => {
  const first = panel(), second = panel()
  first.click()
  first.click()
  second.click()
  assert.equal(first.error(),busy)
  assert.equal(second.error(),busy)
  api.consumePendingPullRequestFix("other","a")
  assert.equal(first.error(),busy)
  assert.equal(second.error(),busy)
  api.consumePendingPullRequestFix("w","a")
  assert.equal(first.error(),null)
  assert.equal(second.error(),null)
  assert.deepEqual(second.paths,[])
})

for (const stopped of [false,true]) test("the delayed listener releases the banner on settlement, stopped=" + stopped, async () => {
  const view = panel()
  view.click()
  view.click()
  assert.equal(view.error(),busy)
  const permission = Promise.withResolvers()
  const sent = []
  const ports = {
    isCurrent: true, modelAuthorityEpoch: "session", chat: { agentPrompt: "draft" },
    waitForPermission: () => permission.promise,
    submitFix: async prompt => { sent.push(prompt); return true },
    reportFailure() { assert.fail("unexpected submission error") },
  }
  let frame, cleanup
  const bindings = {
    ...api, ports, latest: { current: ports },
    input: { selectedWorkspace: { id: "w" }, conversationId: "a" },
    chatInputRef: { current: { form: { isConnected: true, dataset: { pullRequestFixReady: "true" } } } },
    useLayoutEffect: run => { cleanup = run() },
    window: Object.assign(new EventTarget(), { requestAnimationFrame(fn) { frame = fn; return 1 }, cancelAnimationFrame() {} }),
    CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT: "test",
  }
  const source = read("containers/useAgentChatPullRequestFixEvents.ts")
  const listener = source.slice(source.indexOf("  const { isCurrent, modelAuthorityEpoch } = ports"),source.lastIndexOf("}"))
  Function(...Object.keys(bindings),stripTypeScriptTypes(listener))(...Object.values(bindings))
  await Promise.resolve()
  frame()
  if (stopped) stops.set("w:a",1)
  permission.resolve("admitted")
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(view.error(),null,"no external read should be needed to release the banner")
  assert.equal(view.resolution(),null)
  assert.deepEqual(sent,stopped ? [] : ["Fix 7"])
  assert.equal(ports.chat.agentPrompt,"draft")
  assert.equal(api.peekPendingPullRequestFix("w","a"),null)
  cleanup()
})
