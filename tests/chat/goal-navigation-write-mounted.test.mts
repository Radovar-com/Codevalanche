import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type Observation = {
  requests: { method: string; conversation: string; body: Record<string, unknown> | null }[]
  ids: string[]
  errors: unknown[]
  pending: string | null
  revision: number | null
}
declare global {
  var __goalVisit: {
    read(): Observation
    settle(index: number, ok: boolean, id?: string, revision?: number): void
    navigate(id: string): void
    unmount(): void
    resume(): void
  }
  var __idleGoalVisit: () => Promise<void>
}

let compiled: Promise<string> | undefined
const flush = (page: Page) => page.evaluate(() => globalThis.__idleGoalVisit())
async function mount(t: TestContext) {
  compiled ??= buildCodevalancheChromiumBundle({
    stubsByModule: {
      "hooks/useNowMs": "exports.useNowMs = () => 0",
      "lib/localization/codevalancheStudioLocalization": "exports.createCodevalancheStudioMessage = key => ({key}); exports.translateCodevalancheStudio = key => key",
    },
    entry: `
      import React, { useRef, useState } from "react"
      import { createRoot } from "react-dom/client"
      import { unstable_IdlePriority, unstable_scheduleCallback } from "scheduler"
      import { createAgentChatGoalControl } from "@/app/studio/_components/containers/agentChatGoalControl"
      import { useAgentChatGoalRegistry } from "@/app/studio/_components/containers/useAgentChatGoalRegistry"
      const requests = [], errors = []
      window.fetch = (url, init={}) => new Promise(resolve => {
        requests.push({ conversation:url.split("/")[6], method:init.method || "GET",
          body:init.body ? JSON.parse(init.body) : null, resolve })
      })
      let registry, control, navigate, unmount, releaseStop, waitForStop
      let authority = "tenant:user", keepChatKey = false
      const report = error => { if (error) errors.push(error) }
      window.__idleGoalVisit = () => new Promise(resolve => unstable_scheduleCallback(unstable_IdlePriority, resolve))
      window.__goalNavigation = {
        hold() {
          waitForStop = new Promise(resolve => { releaseStop = resolve })
          void control.pauseActiveGoal()
        },
        release() { releaseStop(); waitForStop = undefined },
        navigateBeforeAdoption() { keepChatKey = true; navigate("b") },
        changeAuthority() { authority = "tenant:other"; navigate("b") },
        restoreAuthority() { authority = "tenant:user"; navigate("a") },
      }
      window.__goalVisit = {
        navigate: id => navigate(id), unmount: () => unmount(), resume: () => { void control.resumeActiveGoal() },
        read: () => ({
          requests: requests.map(({conversation, method, body}) => ({conversation, method, body})),
          errors, ids: registry.conversationGoals.map(g => g.id), pending: registry.goalActionPending,
          revision: registry.activeGoal?.controlRevision ?? null,
        }),
        settle(index, ok, id = "goal-a", revision = 1) {
          const r = requests[index]
          const goal = { id, workspaceId:"ws", conversationId:r.conversation, objective:id, status:"active",
            controlState:"running", controlRevision:revision, createdAt:"2026-09-16T00:00:00Z",
            updatedAt:"2026-09-16T00:00:01Z", evidenceRefs:[] }
          r.resolve(Response.json(ok ? {ok, goals:[goal], activeGoal:goal} : {ok, error:"old-request-failed"},
            {status:ok ? 200 : 500}))
        },
      }
      function Owner({id}) {
        const key = useRef("")
        if (!keepChatKey) key.current = "ws:" + id
        registry = useAgentChatGoalRegistry({ workspaceId:"ws", conversationId:id, authorityIdentity:authority,
          activeConversationKeyRef:key, setError:report })
        control = createAgentChatGoalControl({
          state:registry.goalControlState, captureScope:registry.captureGoalScope, isScopeCurrent:registry.isGoalScopeCurrent,
          readActiveGoal:() => registry.activeGoal, readConversationId:() => id, readIsRunningAgent:() => !!waitForStop,
          readIsRunActive:() => false, readDesktopRunId:() => null, readCanCancelDesktopRun:() => false,
          hasBlockingExclusiveRun:() => false, stopActiveRun:() => waitForStop,
          cancelDesktopRun:async () => ({status:"not_required"}), setGoalActionPending:registry.setGoalActionPending,
          setStudioFeedbackToast:() => {}, setError:report, focusComposer:() => {},
          postGoalAction:registry.postGoalActionForConversation,
        })
        return <output>{registry.activeGoal?.id}</output>
      }
      function App() {
        const [id, setId] = useState("a"), [visible, setVisible] = useState(true)
        navigate = setId
        unmount = () => setVisible(false)
        React.useEffect(() => { window.__ready = true }, [])
        return visible ? <Owner id={id}/> : null
      }
      createRoot(document.getElementById("root")).render(<App/>)
    `,
  })
  // The actual goal controller creates an intent with crypto.randomUUID().
  const { page, errors } = await openCodevalancheChromiumBundle(t, await compiled, {
    origin: "https://codevalanche-component.test",
  })
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForFunction(() => globalThis.__goalVisit.read().requests.length === 1)
  await page.evaluate(() => globalThis.__goalVisit.settle(0, true))
  await flush(page)
  assert.equal(await page.locator("output").textContent(), "goal-a")
  return page
}

declare global {
  var __goalNavigation: { hold(): void; release(): void; changeAuthority(): void; restoreAuthority(): void; navigateBeforeAdoption(): void }
}

test('goal operations cannot cross an authority change', async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  assert.equal((await page.evaluate(() => globalThis.__goalVisit.read())).pending, 'pause')
  await page.evaluate(() => globalThis.__goalNavigation.changeAuthority())
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.restoreAuthority())
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  const result = await page.evaluate(() => globalThis.__goalVisit.read())
  assert.deepEqual(result.requests.map(r => r.method), ['GET', 'GET', 'GET'])
  assert.deepEqual(result.errors, [])
})

test('the registry posts the previous goal without disturbing the new visit', async t => {
  const page = await mount(t)
  const read = () => page.evaluate(() => globalThis.__goalVisit.read())
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.navigate('b'))
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.settle(1, true, 'goal-b', 9))
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.resume())
  await flush(page)
  assert.equal((await read()).pending, 'resume')
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  const posted = (await read()).requests.filter(r => r.method === 'POST')
  assert.deepEqual(posted.map(r => [r.conversation, r.body?.action, r.body?.goalId]), [
    ['b', 'resume_goal', 'goal-b'], ['a', 'pause_goal', 'goal-a'],
  ])
  assert.equal(posted[1].body?.expectedControlRevision, 1)
  await page.evaluate(() => globalThis.__goalVisit.settle(3, false))
  await flush(page)
  const result = await read()
  assert.deepEqual(result.ids, ['goal-b'])
  assert.equal(result.pending, 'resume')
  assert.deepEqual(result.errors, [])
  await page.evaluate(() => globalThis.__goalVisit.settle(2, true, 'goal-b', 10))
  await flush(page)
  assert.equal((await read()).revision, 10)
})

test('a submitted pause survives the interval before the next chat adopts its key', async t => {
  const page = await mount(t)
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.navigateBeforeAdoption())
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  const result = await page.evaluate(() => globalThis.__goalVisit.read())
  assert.deepEqual(result.requests.map(r => [r.conversation, r.method]), [
    ['a', 'GET'], ['b', 'GET'], ['a', 'POST'],
  ])
  assert.equal(result.requests[2].body?.action, 'pause_goal')
  await page.evaluate(() => globalThis.__goalVisit.settle(2, false))
  await flush(page)
  assert.deepEqual((await page.evaluate(() => globalThis.__goalVisit.read())).errors, [])
})

test('O70 unmount revokes an unposted pause even after changing conversations', async t => {
  const page = await mount(t)
  const read = () => page.evaluate(() => globalThis.__goalVisit.read())
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  assert.equal((await read()).pending, 'pause')
  await page.evaluate(() => globalThis.__goalVisit.navigate('b'))
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.unmount())
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  const result = await read()
  assert.deepEqual(result.requests.map(r => [r.conversation, r.method]), [['a', 'GET'], ['b', 'GET']])
  assert.deepEqual(result.errors, [])
})

test('O70 a late successful pause cannot replace the goal displayed in another chat', async t => {
  const page = await mount(t)
  const read = () => page.evaluate(() => globalThis.__goalVisit.read())
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.navigate('b'))
  await flush(page)
  await page.evaluate(() => globalThis.__goalVisit.settle(1, true, 'goal-b', 9))
  await flush(page)
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  const sent = await read()
  assert.deepEqual(sent.requests.map(r => [r.conversation, r.method]), [['a', 'GET'], ['b', 'GET'], ['a', 'POST']])
  assert.equal(sent.requests[2].body?.action, 'pause_goal')
  assert.equal(sent.requests[2].body?.goalId, 'goal-a')
  assert.equal(sent.requests[2].body?.expectedControlRevision, 1)
  await page.evaluate(() => globalThis.__goalVisit.settle(2, true, 'goal-a', 2))
  await flush(page)
  const result = await read()
  assert.deepEqual(result.ids, ['goal-b'])
  assert.equal(result.revision, 9)
  assert.equal(result.pending, null)
  assert.deepEqual(result.errors, [])
})

test('returning before a pause lands reads the goal again without adopting the earlier visit response', async t => {
  const page = await mount(t)
  const read = () => page.evaluate(() => globalThis.__goalVisit.read())
  await page.evaluate(() => globalThis.__goalNavigation.hold())
  await flush(page)
  for (const id of ['b', 'a']) {
    await page.evaluate(next => globalThis.__goalVisit.navigate(next), id)
    await flush(page)
    await page.evaluate(next => globalThis.__goalVisit.settle(next === 'b' ? 1 : 2, true, 'goal-' + next), id)
    await flush(page)
  }
  await page.evaluate(() => globalThis.__goalNavigation.release())
  await flush(page)
  assert.equal((await read()).requests[3].body?.action, 'pause_goal')
  await page.evaluate(() => globalThis.__goalVisit.settle(3, true, 'goal-a', 2))
  await flush(page)
  const waiting = await read()
  assert.equal(waiting.revision, 1)
  assert.deepEqual(waiting.requests.slice(4).map(r => [r.conversation, r.method]), [['a', 'GET']])
  await page.evaluate(() => globalThis.__goalVisit.settle(4, true, 'goal-a', 3))
  await flush(page)
  assert.equal((await read()).revision, 3)
  assert.deepEqual((await read()).errors, [])
})
