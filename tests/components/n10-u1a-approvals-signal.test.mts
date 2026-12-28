// n10 U1a 0019 (RV1 A2, B2; integrator 14 Nov; S3 0043/0044 contract): the approvals are read when the
// app's notification stream says they changed, never on a clock; one shared copy feeds the project's tab
// at the top and DECISIONS, so both say the same number even while DECISIONS is not on screen; the
// window hidden reads nothing and reads once on its way back. Mounted in real Chromium; the stream is
// stood in for by `window.__signal()`, the server by `window.fetch` (every read counted).
// `U1A_SOURCE_REVISION` mounts the components as they were at a commit ("Acum").
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const revision = process.env.U1A_SOURCE_REVISION || undefined
const push = { kind: "git_push", repository: "C:/beta", push_url: "https://example.invalid/beta.git", force: false, updates: [{ source: "abc1234", destination: "refs/heads/main", old: null }] }
const waiting = { ok: true, openActions: [{ actionId: "x1", kind: "git_push", action: push, state: "unknown", from: null }, { actionId: "x2", kind: "git_push", action: push, state: "unknown", from: null }] }

async function fixture(t: any, withNotifications = false) {
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    sourceRevision: revision,
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar';
      import {updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
      import {useCodevalancheStudioProjectDecisions} from '@/app/studio/_components/useCodevalancheStudioProjectDecisions';
      if (${withNotifications}) {
        document.documentElement.setAttribute('data-codevalanche-node-on-demand','1');
        window.EventSource = class {
          sequence = 0;
          constructor() {
            window.__frame = (type, sources = []) => {
              this.onmessage?.({data: JSON.stringify({type, sources, epoch: 'approvals-fixture', sequence: ++this.sequence})});
            };
            this.heartbeat = setInterval(() => {
              if (this.sequence) window.__frame('heartbeat');
            }, 200);
          }
          close() { clearInterval(this.heartbeat); }
        };
      }
      updateCodevalancheStudioProjectTabs(()=>({tabs:[{workspaceId:'a',name:'Alpha',conversationId:'ca'},{workspaceId:'b',name:'Beta',conversationId:'cb'}],closed:[],home:null}));
      window.__approvals={};window.__reads=[];window.__hidden=false;window.__failedCards=null;
      Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.__hidden?'hidden':'visible'});
      globalThis.routes=[];window.fetch=async(url)=>{const m=String(url).match(/workspaces\\/([^/]+)\\/projects\\/approvals$/);if(m){window.__reads.push(m[1]);return new Response(JSON.stringify(window.__approvals[m[1]]||{ok:true,openActions:[]}),{status:200,headers:{'content-type':'application/json'}})}
        const cards=String(url).match(/workspaces\\/([^/]+)\\/projects\\/owner-cards$/);
        if(cards && cards[1] === window.__failedCards) return Response.json({ok:false},{status:503});
        if(cards) return Response.json({ok:true,cards:[]});
        return new Response(JSON.stringify({ok:true}),{status:200,headers:{'content-type':'application/json'}})};
      const workspaces=[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}].map(row=>({...row,tenantId:'tenant',ownerId:'owner',rootDir:'C:/fixture/'+row.id,createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'}));
      // DECISIONS of Beta, while its left bar shows TASKS (not on screen): the count it would show.
      function Decisions(){
        const view=useCodevalancheStudioProjectDecisions({project:{id:'b'},conversations:[],active:false});
        return <output data-testid="decisions-count" data-actions={JSON.stringify(view.ownerApprovals?.openActions.map(row=>row.actionId) ?? [])}>{view.count}</output>;
      }
      function Fixture(){return <><CodevalancheStudioProjectTabBar workspaces={workspaces} selectedWorkspaceId={'a'} selectedConversationId={'ca'} selectedConversationTitle="Fixture"
        onNavigateWorkspace={()=>{}} sidebarCollapsed={false} onToggleSidebar={()=>{}} desktopActions={null}/><Decisions/></>}
      createRoot(document.getElementById('root')).render(<Fixture/>);globalThis.__ready=true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": `const router={push:path=>globalThis.routes.push(path)};exports.useRouter=()=>router;` },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      // The app's one notification stream, connected: \`__signal('approvals')\` is a change of that source.
      ...(!withNotifications ? { "lib/desktop/notifications/stateNotificationClient": `const subs=[];window.__observed=[];window.__signal=s=>{for(const o of subs)if(o.source===s)o.refresh()};
        exports.STATE_SOURCES=['settings','updates','unread','running','automations','automation-health','approvals'];
        exports.observeWithStateNotifications=(source,refresh,startPolling)=>{const o={source,refresh};subs.push(o);window.__observed.push(source);return()=>{subs.splice(subs.indexOf(o),1)}};
        exports.getStateNotificationClient=()=>({subscribe(source,refresh,availability){
          availability?.(true);return exports.observeWithStateNotifications(source,refresh);
        },read:(s,k,l)=>l(),healthy:()=>true,forget(){},reportRead(){}});` } : {}),
      "app/studio/_components/CodevalancheAppIconBadge": `exports.useCodevalancheUnreadConversationItems=()=>[];`,
      "app/studio/_components/useCodevalancheRunningWork": `exports.CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS=300;exports.useCodevalancheRunningWork=()=>({items:[]});exports.refreshCodevalancheRunningWork=async()=>{};`,
      "app/studio/_components/CodevalancheWindowControls": `exports.useCodevalancheWindowControlsModel=()=>({dragRegionAttribute:'data-fixture-drag',rendererDrawsControls:true,stripHeight:36});`,
      "app/studio/_components/CodevalancheStudioProjectIcon": `exports.CodevalancheStudioProjectIcon=()=>null;`,
      "app/studio/_components/CodevalancheStudioProjectTabCard": `exports.CodevalancheStudioProjectTabCard=()=>null;`,
    },
  }), { fakeClock: true })
}
const reads = (page: any) => page.evaluate(() => [...(window as any).__reads].sort())
const tab = (page: any, name: string) => page.evaluate((n: string) => document.querySelector(`[role=tab][aria-label^="${n}"]`)?.getAttribute("aria-label"), name)

test("U1a 0019: read on the approvals signal, never on a clock; the top tab and DECISIONS say the same; hidden reads nothing", async t => {
  const { page, errors } = await fixture(t)
  await page.getByRole("tab", { name: /^Beta/ }).waitFor()
  // Watching starts with one read of each watched project (Beta twice over: its tab and DECISIONS share one copy).
  await page.waitForFunction(() => (window as any).__reads.length >= 2)
  await page.clock.runFor(400)
  assert.deepEqual(await reads(page), ["a", "b"], "one read per project, however many places show it")
  assert.ok((await page.evaluate(() => (window as any).__observed)).includes("approvals"), "the approvals source of the stream is observed")
  // At rest: nothing, for longer than any former poll.
  await page.clock.runFor(16_000)
  assert.deepEqual(await reads(page), ["a", "b"], "zero reads at rest")
  // A request appears: the stream signals, each watched project is read once, and both places count it.
  await page.evaluate((value: unknown) => { (window as any).__approvals.b = value; (window as any).__reads = []; (window as any).__signal("approvals") }, waiting)
  await page.waitForFunction(() => document.querySelector('[role=tab][aria-label^="Beta"]')?.getAttribute("aria-label") === "Beta: 2 waiting for you")
  assert.equal(await page.getByTestId("decisions-count").innerText(), "2", "DECISIONS, not on screen, says the same as the top tab (B2)")
  assert.equal(await tab(page, "Alpha"), "Alpha", "Beta's approval does not change Alpha's count")
  assert.equal(await page.getByTestId("decisions-count").getAttribute("data-actions"), JSON.stringify(["x1", "x2"]))
  await page.clock.runFor(300)
  assert.deepEqual(await reads(page), ["a", "b"])
  // Another source's change reads nothing.
  await page.evaluate(() => { (window as any).__reads = []; (window as any).__signal("running") })
  await page.clock.runFor(300)
  assert.deepEqual(await reads(page), [])
  // Window hidden: a signal reads nothing; back in view: one read each, and the answer shows.
  await page.evaluate(() => { (window as any).__hidden = true; document.dispatchEvent(new Event("visibilitychange")); (window as any).__approvals.b = { ok: true, openActions: [] }; (window as any).__signal("approvals") })
  await page.clock.runFor(500)
  assert.deepEqual(await reads(page), [], "hidden: nothing is read")
  assert.equal(await tab(page, "Beta"), "Beta: 2 waiting for you")
  await page.evaluate(() => { (window as any).__hidden = false; document.dispatchEvent(new Event("visibilitychange")) })
  await page.waitForFunction(() => document.querySelector('[role=tab][aria-label^="Beta"]')?.getAttribute("aria-label") === "Beta")
  assert.equal(await page.getByTestId("decisions-count").innerText(), "0")
  assert.deepEqual(await reads(page), ["a", "b"])
  assert.deepEqual(errors, [])
})

test("a failed owner-card read restores fallback until every watched project recovers", async t => {
  const { page, errors } = await fixture(t, true)
  await page.waitForFunction(() => (window as any).__reads.length === 2 && typeof (window as any).__frame === "function")
  await page.evaluate((value: unknown) => {
    const fixture = window as any
    fixture.__approvals.b = value
    fixture.__failedCards = "b"
    fixture.__frame("ready")
  }, waiting)
  await page.getByRole("tab", { name: "Beta: 2 waiting for you" }).waitFor()
  assert.equal(await page.getByTestId("decisions-count").getAttribute("data-actions"), JSON.stringify(["x1", "x2"]))
  await page.evaluate(() => {
    const fixture = window as any
    fixture.__reads = []
    fixture.__failedCards = null
    fixture.__approvals.b = { ok: true, openActions: [] }
  })
  await page.clock.runFor(15_001)
  await page.getByRole("tab", { name: "Beta", exact: true }).waitFor({ timeout: 1_000 })
  const recovered = await reads(page)
  assert.deepEqual(recovered, ["b"], "only Beta needs a retry on the connected stream")
  await page.clock.runFor(15_001)
  assert.deepEqual(await reads(page), recovered, "both successful reads park the fallback again")
  assert.deepEqual(errors, [])
})

// S3 0044: who asks, where a raw push goes, and a Codex MCP question the app cannot see into.
test("U1a 0019: the card of an unknown action says who asked, the address the guard resolved, and Codex's own words as its words", async t => {
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [
    { actionId: "r1", kind: "git_raw", state: "unknown", from: { coordinator: false, title: "Plata" },
      action: { kind: "git_raw", repository: "C:/magazin", subcommand: "push", arguments: ["--all"], remote_url: "https://github.com/radovar/magazin.git" } },
    { actionId: "r2", kind: "harness_command", state: "unknown", from: { coordinator: true, title: null },
      action: { kind: "harness_command", repository: "C:/magazin", command: "slack Send the report to #ops?", target: null,
        call: { server: "slack", tool: null, arguments: null, question: "Send the report to #ops?" } } },
    { actionId: "r3", kind: "harness_command", state: "unknown", from: null,
      action: { kind: "harness_command", repository: "C:/magazin", command: "git push", target: { url: "https://gitlab.invalid/x.git" } } },
  ] } })
  const cards = page.getByTestId("owner-unknown-action")
  await cards.first().waitFor()
  assert.equal(await cards.count(), 3)
  const [raw, codex, shell] = await cards.allInnerTexts()
  assert.match(raw!, /De la agentul „Plata”\./)
  assert.match(raw!, /Către https:\/\/github\.com\/radovar\/magazin\.git/)
  assert.match(raw!, /Rulează în C:\/magazin/)
  assert.match(codex!, /De la Coordonator\./)
  assert.equal(await cards.nth(1).getByTestId("owner-approval-tool").innerText(), "slack")
  assert.match(await cards.nth(1).getByTestId("owner-approval-question").innerText(), /Cu cuvintele lui Codex, neverificate de aplicație:[\s\S]*Send the report to #ops\?/)
  assert.match(codex!, /Aplicația nu vede ce unealtă rulează și nici cu ce argumente\./)
  assert.equal(await cards.nth(1).getByTestId("owner-approval-argument").count(), 0)
  assert.match(shell!, /Dintr-o conversație fără proiect\./)
  assert.match(shell!, /Către https:\/\/gitlab\.invalid\/x\.git/)
  assert.equal(await cards.nth(2).getByTestId("owner-approval-command").innerText(), "git push")
  assert.equal(await page.locator("[disabled], [aria-disabled=true]").count(), 0)
})
