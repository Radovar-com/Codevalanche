import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioCoordinatorAwayLine, codevalancheStudioAwayRevision, isCodevalancheStudioAwayLineWrong } from "../../app/studio/_components/codevalancheStudioCoordinatorAwayModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { describeCodevalancheStudioTeamRow } from "../../app/studio/_components/codevalancheStudioTeamText.ts"

// 23 Dec 2026: after the app closed on a working agent the owner reads why it did not start again, and the line at the
// top of the Coordinator's chat never says "to check" of work the panel shows verified. The facts are the ones
// `cut_off_tests.rs` and `merge_tests.rs` read from the engine.

const at = 1_766_500_000_000
const closedTwice = { outcome: "failed", reason: "The run was interrupted.", code: "app_closed_twice", atMs: at, copyThere: true }
const task = (id: string, more: object = {}) => ({ assignmentId: id, threadId: id, assignmentRevision: 1, conversationId: `chat-${id}`, title: id, state: "stopped", ownerStatus: { group: "can_close" }, ...more })
const rowOf = (more: object) => buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [task("Import", more)], coordinatorConversationId: "coord" }, view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never).rows[0]!
const say = (more: object) => describeCodevalancheStudioTeamRow(rowOf(more), ((key: string) => key.replace("studio.coordinator.team.", "")) as never, () => "")
const change = (id: string, kind: string, more: object = {}) => ({ identity: `worker:${id}`, kind, agentId: id, title: id, attempt: 1, state: { attempt: 1, status: kind }, ...more })
const reported = task("Import", { state: "done_not_verified", ownerStatus: { group: "to_check" } }), verified = task("Import", { state: "verified" })
const worker = { agentId: "Import", title: "Import", conversationId: "chat-Import", attempt: 1, status: "reported" }

test("the row says why it was not started again, and of its copy only what was found", () => {
  assert.equal(say({ nativeError: closedTwice }), "failed · appClosedTwice copyThere")
  assert.equal(say({ nativeError: { ...closedTwice, code: "app_closed_long_turn", copyThere: false } }), "failed · appClosedLong")
  assert.equal(say({ nativeError: { outcome: "failed", reason: "network" } }), "failed", "a failure nobody explained keeps its one word")
  assert.equal(say({ nativeError: { ...closedTwice, code: "constructor" } }), "failed", "a code this screen does not know says nothing")
})

test("the line says what became of each agent the app closed on, the ones to act on first", () => {
  const line = buildCodevalancheStudioCoordinatorAwayLine({ workers: [worker], visit: { since: { atMs: 1 }, changes: [
    change("Docs", "reported", { unchecked: true }), change("Login", "working", { interrupted: "started_again" }), change("Import", "blocked", { status: "failed", interrupted: "not_started_again" }),
    change("Push", "blocked", { status: "waiting", interrupted: "step_unconfirmed" }), change("Export", "blocked", { status: "stop_unconfirmed" }),
    { identity: "decision:result:Theme", kind: "decision", decisionId: "result:Theme", asks: "result", agentId: "Theme", author: { kind: "worker", agentId: "Theme", title: "Theme" } }] as never } })
  assert.deepEqual([...line.parts, ...line.rest].map(part => `${part.who} ${part.text}`), ["Theme waitsAnswer", "Import notStartedAgain", "Push stepUnconfirmed", "Export stopUnconfirmed", "Login startedAgain", "Docs finished"])
  assert.deepEqual(line.parts[1]!.target, { kind: "agent", agentId: "Import", conversationId: "chat-Import" }, "it opens the agent's thread")
})

test("'to check' is wrong once the panel shows it verified, though its result reads the same", () => {
  const line = buildCodevalancheStudioCoordinatorAwayLine({ visit: { since: { atMs: 1 }, changes: [change("Import", "reported")] as never } })
  assert.deepEqual([reported, verified].map(row => isCodevalancheStudioAwayLineWrong(line, [row] as never)), [false, true])
  const missionResult = { workers: [worker] }
  assert.notEqual(codevalancheStudioAwayRevision({ missionResult, tasks: [reported] } as never), codevalancheStudioAwayRevision({ missionResult, tasks: [verified] } as never))
})

test("on the screen: a verdict replaces 'to check' by itself, and the failed line in the chat says why", async t => {
  const view = (row: object, visit: object) => ({ coordinatorConversationId: "coord", threads: [], visit: { since: { atMs: 1 }, changes: [visit] }, ownerDecisions: { items: [] }, missionResult: { workers: [worker] }, tasks: [row] })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectsAgentMention": "const React=require('react');exports.CodevalancheStudioProjectsAgentMention=({children})=>React.createElement('span',null,children);" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioCoordinatorAwayLine as Line} from '@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
      import {CodevalancheStudioCoordinatorEventRow as Row} from '@/app/studio/_components/CodevalancheStudioCoordinatorEventRow';
      window.__view=${JSON.stringify(view(reported, change("Import", "reported")))};window.__reads=0;
      window.fetch=async()=>{window.__reads++;return new Response(JSON.stringify({ok:true,view:window.__view}),{status:200,headers:{'content-type':'application/json'}})};
      const event={key:'agentFailed',agentTitle:'Import',agentConversationId:'chat-Import'};
      function App(){const [overview,setOverview]=React.useState(window.__view);window.__overview=setOverview;
        return <Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview,summary:null,openThread(){},refresh(){}}}><Line/>
          <Row event={event} createdAt={new Date(${at - 60_000}).toISOString()}/><Row event={event} createdAt={new Date(${at + 5}).toISOString()}/></Context.Provider>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 700, height: 500 } })
  page.setDefaultTimeout(8_000)
  const part = page.getByTestId("coordinator-away-part")
  await part.waitFor()
  assert.equal(await part.textContent(), "Import finished, to check")
  assert.equal(await page.getByTestId("coordinator-event-reason").count(), 0)
  const show = (next: object) => page.evaluate(next => { (window as any).__view = next; (window as any).__overview(next) }, next)
  await show(view(verified, change("Import", "verified", { checkId: 3 })))
  await page.waitForFunction(() => document.querySelector('[data-testid="coordinator-away-part"]')?.getAttribute("data-text") === "verified")
  assert.equal(await page.evaluate(() => (window as any).__reads), 2, "read once more, not again and again")

  await show(view(task("Import", { nativeError: closedTwice }), change("Import", "blocked", { status: "failed", interrupted: "not_started_again" })))
  await page.getByTestId("coordinator-event-reason").waitFor()
  assert.equal(await page.getByTestId("coordinator-event-reason").count(), 1, "the earlier failure had its own reason")
  assert.equal(await page.getByTestId("coordinator-event-reason").textContent(), ": The app closed twice while it was working, so it was not started again by itself. Its own copy of the project is still there.")
  assert.deepEqual(errors, [])
})
