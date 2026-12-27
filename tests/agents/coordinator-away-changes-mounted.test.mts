import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioCoordinatorAwayLine, codevalancheStudioAwayRevision, readCodevalancheStudioAwayParts, type AwayVisit } from "../../app/studio/_components/codevalancheStudioCoordinatorAwayModel.ts"

// F05 (22 Dec 2026): on return every change can be opened, the ones behind "+N more" included, and only
// what the owner opened or marked is read, in the state that was on the screen.

const worker = (id: string, kind: AwayVisit["changes"][number]["kind"], more: object = {}) =>
  ({ identity: `worker:${id}`, kind, agentId: id, title: id, attempt: 1, state: { attempt: 1, status: kind }, ...more })
const changes: AwayVisit["changes"] = [
  { identity: "decision:d1", kind: "decision", decisionId: "d1", author: { kind: "worker", agentId: "Bank", title: "Bank" }, state: { state: "open" } },
  worker("Import", "blocked", { status: "failed" }),
  worker("Login", "verified", { recovered: true, failedRunId: "run-1" }),
  worker("Export", "verified"),
  worker("Docs", "reported"),
  worker("Theme", "stopped"),
  { identity: "decision:d0", kind: "resolved", decisionId: "d0", author: { kind: "worker", agentId: "Cards", title: "Cards" }, outcome: { action: "approved", atMs: 1 }, state: { state: "resolved" } },
]
const people = ["Bank", "Import", "Login", "Export", "Docs", "Theme", "Cards"].map(id => ({ agentId: id, title: id, conversationId: `chat-${id}`, attempt: 1, status: "working" }))
const decision = (id: string, agent: string, state: string) => ({ decisionId: id, kind: "worker_approval" as const, state, author: { kind: "worker" as const, agentId: agent, title: agent },
  destination: { conversationId: `chat-${agent}`, runId: null, agentId: agent }, requestRef: `ref-${id}` })
const view = { coordinatorConversationId: "coord", threads: [], visit: { since: { atMs: 1 }, changes }, ownerDecisions: { items: [decision("d1", "Bank", "open"), decision("d0", "Cards", "resolved")] }, missionResult: { workers: people } }

test("rules: no change is lost, a repaired failure is one repaired change, and only a new outcome is an update", () => {
  const line = buildCodevalancheStudioCoordinatorAwayLine({ visit: view.visit, decisions: view.ownerDecisions.items, workers: people })
  assert.deepEqual([...line.parts, ...line.rest].map(part => part.text), ["waitsApproval", "failed", "recovered", "verified", "reported", "agentStopped", "approved"])
  assert.equal(line.parts.length, 3)
  assert.ok([...line.parts, ...line.rest].every(part => part.target.conversationId), "every change has its place to open")
  assert.deepEqual(readCodevalancheStudioAwayParts(line.parts.slice(0, 1)), { "decision:d1": { state: "open" } })
  assert.equal(codevalancheStudioAwayRevision(view), codevalancheStudioAwayRevision({ ...view, missionResult: { workers: [...people].reverse() } }))
  assert.notEqual(codevalancheStudioAwayRevision(view), codevalancheStudioAwayRevision({ ...view, ownerDecisions: { items: [decision("d1", "Bank", "resolved")] } }))
})

test("the rest opens exactly what is counted; opening reads one, the mark reads what was shown, nothing is read by leaving", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioCoordinatorAwayLine as Line} from '@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
      window.__view=${JSON.stringify(view)};window.__posts=[];window.__opened=[];window.__reads=0;
      window.fetch=async(url,init)=>{
        const json=value=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
        if(init?.method==='POST'){const body=JSON.parse(init.body);window.__posts.push(body);
          if(body.action==='visit_read')window.__view={...window.__view,visit:{...window.__view.visit,changes:window.__view.visit.changes.filter(c=>JSON.stringify(body.seen[c.identity])!==JSON.stringify(c.state))}};
          return json({ok:true,visit:{atMs:2}})}
        window.__reads++;setTimeout(()=>{window.__settled=window.__reads},0);return json({ok:true,view:window.__view});
      };
      function App(){const [overview,setOverview]=React.useState(window.__view);window.__overview=setOverview;
        return <Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview,summary:null,openThread:(...args)=>window.__opened.push(args)}}><Line/></Context.Provider>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 700, height: 500 } })
  page.setDefaultTimeout(8_000)
  const parts = page.getByTestId("coordinator-away-part")
  const identities = (id: string) => page.getByTestId(id).evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("data-identity")))
  const posts = () => page.evaluate(() => (window as any).__posts.map((post: any) => [post.action, post.conversationId, Object.keys(post.seen)]))
  await parts.nth(2).waitFor()

  // Leaving and coming back reads again and marks nothing.
  await page.evaluate(() => { window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")) })
  await page.waitForFunction(() => (window as any).__reads >= 2)
  assert.deepEqual(await posts(), [])

  // By keyboard: the four that did not fit, and one of them opens its own thread.
  await page.getByTestId("coordinator-away-more").focus()
  await page.keyboard.press("Enter")
  await page.getByTestId("coordinator-away-rest").nth(3).waitFor()
  assert.deepEqual(await identities("coordinator-away-rest"), ["worker:Export", "worker:Docs", "worker:Theme", "decision:d0"])
  await page.getByTestId("coordinator-away-rest").nth(1).click()
  // The menu opens the thread once it has closed.
  await page.waitForFunction(() => (window as any).__opened.length > 0)
  assert.deepEqual(await page.evaluate(() => (window as any).__opened.map((args: unknown[]) => args[0])), ["chat-Docs"])
  assert.deepEqual(await posts(), [["visit_read", "coord", ["worker:Docs"]]])

  // Something new lands while the summary is open: it is offered, and the mark reads only what was shown.
  await page.waitForFunction(() => !(window as any).__view.visit.changes.some((c: any) => c.agentId === "Docs") && (window as any).__settled === (window as any).__reads)
  assert.equal(await page.getByTestId("coordinator-away-update").count(), 0)
  await page.evaluate(() => {
    const at = (window as any).__view
    const next = { ...at, missionResult: { workers: at.missionResult.workers.map((w: any) => w.agentId === "Theme" ? { ...w, attempt: 2, status: "failed" } : w) },
      visit: { ...at.visit, changes: at.visit.changes.map((c: any) => c.agentId === "Theme" ? { ...c, kind: "blocked", status: "failed", state: { attempt: 2, status: "failed" } } : c) } }
    ;(window as any).__view = next; (window as any).__overview(next)
  })
  await page.getByTestId("coordinator-away-update").waitFor()
  await page.getByTestId("coordinator-away-read").click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="coordinator-away-part"]').length === 1)
  assert.deepEqual(await identities("coordinator-away-part"), ["worker:Theme"], "the new failure was never on the screen, so it is not read")
  assert.equal(await page.getByTestId("coordinator-away-more").count(), 0)
  assert.deepEqual(errors, [])
})
