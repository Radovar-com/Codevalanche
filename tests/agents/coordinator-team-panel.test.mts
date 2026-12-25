import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioDecisions, countCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam, countCodevalancheStudioTeamSection, CODEVALANCHE_STUDIO_TEAM_NO_FILTER as NO_FILTER, filterCodevalancheStudioTeam, holdCodevalancheStudioTeamOrder } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"
import { describeCodevalancheStudioTeamRow } from "../../app/studio/_components/codevalancheStudioTeamText.ts"
import { parseCodevalancheStudioTeamPlaces, serializeCodevalancheStudioTeamPlaces, type TeamPlace } from "../../app/studio/_components/codevalancheStudioTeamPlacesRecord.ts"
import { createStudioProjectsViewRead } from "../../app/studio/_components/codevalancheStudioProjectsViewRead.ts"

// F01 (22 Dec 2026): one projection feeds the list, the header and their numbers.

const at = "2026-12-22T10:00:00Z"
const task = (id: string, more: object = {}) => ({ assignmentId: id, conversationId: `chat-${id}`, title: id, state: "running", updatedAt: at, modelId: "codex:gpt", ownerStatus: { group: "working" }, ...more })
const step = (done: boolean, isNew = false) => ({ title: "s", done, ...isNew ? { new: true } : {} })
const tasks = [
  task("Plăți", { ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, state: "reported", requestId: "r2" }),
  task("Import", { nativeError: { outcome: "failed" }, state: "error", ownerStatus: { group: "working" }, requestId: "r1" }),
  task("Login", { steps: [step(true), step(true), step(false), step(false, true)], requestId: "r2", modelId: "claude:opus" }),
  task("Export", { state: "queued", queueReason: "waiting_dependency", after: [{ title: "Login" }], requestId: "r2" }),
  task("Docs", { state: "reported", ownerStatus: { group: "to_check" } }),
  task("Theme", { state: "verified", ownerStatus: { group: "can_close" } }),
  task("Old", { state: "stopped", ownerStatus: { group: "closed" }, closedBy: "coordinator" }),
  task("Gone", { ownerStatus: { group: "deleted" } }),
] as never[]
const run = (conversationId: string, more: object = {}) => ({ runId: `run-${conversationId}`, workspaceId: "w1", conversationId, needsAttention: null, attentionId: null, liveness: "live", startedAt: at, ...more })
const running = [run("chat-Login", { currentStepTitle: "Writing the form", lastTs: at }), run("chat-Loose", { currentStepTitle: null, lastTs: at })] as never[]
const conversations = [{ id: "coord", title: "Coordinator" }, ...["Plăți", "Import", "Login", "Export", "Docs", "Theme", "Old"].map(id => ({ id: `chat-${id}`, title: id })), { id: "chat-Loose", title: "Loose" }]
const overview = { tasks, coordinatorConversationId: "coord", currentRequestId: "r2" } as never
const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations, running, projections: new Map(), tasks, overview } as never)
const build = (more: object = {}) => buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running, titles: new Map(conversations.map(row => [row.id, row.title])), coordinatorTitle: "Coordinator", ...more } as never)
const drawn = (filter = NO_FILTER, team = build()) => filterCodevalancheStudioTeam(team, filter).sections.map(section => `${section.id}: ${section.rows.map(row => `${row.title}=${row.state}`).join(", ")}`)

test("each agent is once, in what it means for the owner; waiting for an agent, a stop and a failure are different things", () => {
  assert.deepEqual(drawn(), ["decide: Plăți=asks", "attention: Import=failed", "working: Login=working, Loose=working", "waiting: Export=waits_check",
    "check: Docs=to_check", "finished: Theme=verified, Old=stopped"])
  const login = build().rows.find(row => row.title === "Login")!
  assert.deepEqual([login.steps, login.action], [{ done: 2, total: 4, added: 1 }, { text: "Writing the form", at }])
  assert.deepEqual(build().rows.find(row => row.title === "Export")!.after, ["Login"])
  const lost = build({ running: [run("chat-Login", { liveness: "stale", currentStepTitle: "Writing the form", lastTs: at })] }).rows.find(row => row.title === "Login")!
  assert.deepEqual([lost.state, lost.connection, lost.action], ["working", "lost", null], "no news is not a stop, and an old action is not told as the current one")
})

test("a queued agent's row names only the agents its reason is about, and all of them when their states are not told", () => {
  const after = [{ title: "Light", state: "failed" }, { title: "Dark", state: "ready" }, { title: "Icons", state: "waiting" }, { title: "Fonts", state: "undelivered" }]
  const named = (queueReason: string, list: object[]) => buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [task("Review", { state: "queued", queueReason, after: list })], coordinatorConversationId: "coord" },
    view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never).rows[0]!.after
  assert.deepEqual(["dependency_failed", "waiting_dependency", "waiting_delivery"].map(reason => named(reason, after)), [["Light"], ["Icons"], ["Fonts"]])
  assert.deepEqual(named("dependency_failed", after.map(({ title }) => ({ title }))), ["Light", "Dark", "Icons", "Fonts"])
})

test("merged is not said to be verified when nobody checked it", () => {
  const merge = { state: "merged" }, states = [task("a", { state: "verified", ownerStatus: { group: "closed" }, merge }), task("b", { state: "reported", ownerStatus: { group: "closed" }, merge }),
    task("c", { state: "reported", ownerStatus: { group: "can_close" }, merge })]
  assert.deepEqual(buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: states, coordinatorConversationId: "coord" }, view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never)
    .rows.map(row => row.state), ["merged", "merged_unverified", "merged_unverified"])
})

test("an action keeps the time the agent said it; twins are told apart by their start, or by their order; a verifier's end is not work to check", () => {
  const said = build({ running: [run("chat-Login", { currentStepTitle: "Writing the form", currentStepAt: "2026-12-22T08:00:00Z", lastTs: at })] }).rows.find(row => row.title === "Login")!
  assert.deepEqual(said.action, { text: "Writing the form", at: "2026-12-22T08:00:00Z" })
  const planless = build({ running: [run("chat-Login", { currentStepTitle: "Writing the form", currentStepAt: null, lastTs: at })] }).rows.find(row => row.title === "Login")!
  assert.equal(planless.action?.at, at, "a step with no time of its own keeps when the run was last heard")
  const of = (tasks: object[]) => buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks, coordinatorConversationId: "coord" }, view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never)
  const twin = (id: string, atMs: number | null, more: object = {}) => task(id, { title: "Tests", started: { why: "first", atMs }, ...more })
  assert.deepEqual(of([twin("a", 60_000), twin("b", 600_000), task("c")]).rows.map(row => row.apart), [{ startedAt: "1970-01-01T00:01:00.000Z" }, { startedAt: "1970-01-01T00:10:00.000Z" }, null])
  assert.deepEqual(of([twin("a", 60_000), twin("b", 61_000)]).rows.map(row => row.apart), [{ place: 1 }, { place: 2 }])
  assert.deepEqual(of([twin("a", null), twin("b", null, { modelId: "claude:opus" })]).rows.map(row => row.apart), [null, null], "the model already says it")
  const verifier = of([task("v", { state: "done_not_verified", ownerStatus: { group: "to_check" }, verifierOf: { threadId: "a", title: "Import" } })])
  assert.deepEqual([verifier.rows[0]!.section, verifier.counts.check, describeCodevalancheStudioTeamRow(verifier.rows[0]!, ((key: string) => key) as never, () => "")], ["finished", 0, "studio.projectSettings.window.barVerifierFor"])
})

test("two requests in one conversation are two for the header, the tab and the section, and the row says which one it shows", () => {
  const question = (requestId: string) => ({ requestId, state: "open", question: requestId, options: [{ label: "a" }, { label: "b" }], atMs: 1 })
  const asked = { ...overview as object, tasks: [], ownerQuestions: [question("One?"), question("Two?")] }
  const waiting = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations, running: [], projections: new Map(), tasks: [], overview: asked } as never)
  const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview: asked, view: waiting, running: [], coordinatorTitle: "Coordinator" } as never)
  assert.deepEqual([team.counts.decide, waiting.count, countCodevalancheStudioDecisions({ workspaceId: "w1", running: [], overview: asked } as never), countCodevalancheStudioTeamSection("decide", team.rows)], [2, 2, 2, 2])
  assert.equal(describeCodevalancheStudioTeamRow(team.rows[0]!, ((key: string, values: object) => `${key} ${JSON.stringify(values)}`) as never, () => ""), 'One? · studio.decisions.ofN {"index":1,"total":2}')
})

test("the numbers are the drawn rows and the decisions the header counts, unknown actions included", () => {
  const team = build({ unknownActions: 2 })
  assert.equal(team.counts.decide, view.count + 2)
  for (const section of filterCodevalancheStudioTeam(team, NO_FILTER).sections) assert.equal(section.rows.length, team.counts[section.id])
})

test("one agent is found with the agents that check it, and a row that ended opens at the attempt it speaks of (F01-10, F01-43)", () => {
  const list = [task("Import", { state: "error", nativeError: { outcome: "failed" }, lastRunId: "run-7" }), task("Check", { state: "done_not_verified", ownerStatus: { group: "to_check" }, verifierOf: { threadId: "Import", title: "Import" }, lastRunId: "run-8" }),
    task("Login", { lastRunId: "run-9" }), task("Refused", { state: "error", nativeError: { outcome: "failed" } })]
  const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: list, coordinatorConversationId: "coord" }, view: { waiting: [], waitingConversationIds: [] }, running: [], coordinatorTitle: "C" } as never)
  assert.deepEqual(team.rows.map(row => row.runId), ["run-7", "run-8", null, null], "work that goes on is at its end, and a refused start left no attempt")
  assert.deepEqual(drawn({ ...NO_FILTER, agent: "Import" }, team), ["attention: Import=failed", "finished: Check=finished"])
  assert.deepEqual(drawn({ ...NO_FILTER, agent: "Check" }, team), ["finished: Check=finished"])
  const kept = parseCodevalancheStudioTeamPlaces(serializeCodevalancheStudioTeamPlaces(new Map([["w1", { destination: "threads", filter: { ...NO_FILTER, agent: "Import" }, top: 0, row: null } as TeamPlace]])))
  assert.equal(kept.get("w1")!.filter.agent, "Import")
  assert.equal(parseCodevalancheStudioTeamPlaces('[["w1",{"model":null}]]').get("w1")!.filter.agent, null, "a place written before this filter")
})

test("a filter says what it leaves out; words are found without accents; unknown requests are nobody's", () => {
  assert.deepEqual(drawn({ ...NO_FILTER, query: "PLATI" }), ["decide: Plăți=asks"])
  assert.deepEqual(drawn({ ...NO_FILTER, state: "stopped" }), ["attention: Import=failed", "finished: Old=stopped"])
  assert.deepEqual(drawn({ ...NO_FILTER, model: "claude:opus" }), ["working: Login=working"])
  const request = filterCodevalancheStudioTeam(build(), { ...NO_FILTER, scope: "request" })
  assert.deepEqual([request.shown, request.decisionsElsewhere, request.unknownRequest], [3, 0, 3])
  const other = buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { ...overview as object, currentRequestId: "r1" }, view, running, coordinatorTitle: "Coordinator" } as never)
  assert.equal(filterCodevalancheStudioTeam(other, { ...NO_FILTER, scope: "request" }).decisionsElsewhere, 1)
})

test("while the owner reads, rows keep their place and new ones come last in their section", () => {
  const before = filterCodevalancheStudioTeam(build(), NO_FILTER).sections
  const shown = before.map(section => ({ id: section.id, keys: section.rows.map(row => row.key) }))
  const next = filterCodevalancheStudioTeam(buildCodevalancheStudioTeam({ workspaceId: "w1", view, running, coordinatorTitle: "Coordinator", overview: { coordinatorConversationId: "coord",
    tasks: [task("New"), ...tasks.filter((row: any) => row.title !== "Old").map((row: any) => row.title === "Login" ? { ...row, state: "verified", ownerStatus: { group: "can_close" } } : row)] } } as never), NO_FILTER).sections
  const held = holdCodevalancheStudioTeamOrder(shown, next).map(section => `${section.id}: ${section.rows.map(row => `${row.title}=${row.state}`).join(", ")}`)
  assert.equal(held[2], "working: Login=verified, =working, New=working", "Login keeps its place and says it is verified")
  assert.equal(held.at(-1), "finished: Theme=verified")
})

test("a project's place survives a restart, without the search and without what cannot be read", () => {
  const place: TeamPlace = { destination: "results", filter: { scope: "request", state: "working", agent: "a1", model: "m", query: "private words" }, top: 120, row: "task:1" }
  const raw = serializeCodevalancheStudioTeamPlaces(new Map([["w1", place]]))
  assert.ok(!raw.includes("private words"))
  assert.deepEqual(parseCodevalancheStudioTeamPlaces(raw).get("w1"), { ...place, filter: { ...place.filter, query: "" } })
  assert.deepEqual([...parseCodevalancheStudioTeamPlaces('[["w1",{"destination":"x","state":"y","top":-3}],7]')], [["w1", { destination: "threads", filter: NO_FILTER, top: 0, row: null }]])
  assert.equal(parseCodevalancheStudioTeamPlaces("{broken").size, 0)
})

test("a failed update keeps the last known project with its time; a refusal clears it", async t => {
  let answer = () => Response.json({ ok: true, view: { coordinatorConversationId: "coord", threads: [], tasks: [] } })
  t.mock.method(globalThis, "fetch", async () => answer())
  const display = { attention: { phase: "ready", view: null }, overview: null, library: null } as any
  const read = createStudioProjectsViewRead({ scopeKey: "s", workspaceId: "w1", conversationId: "coord" } as never, display, "overview", () => true)
  let changed = () => {}
  const next = (action: () => void) => new Promise<void>(resolve => { changed = resolve; action() })
  await new Promise<void>(resolve => { const stop = () => { if (display.overview?.phase === "ready") resolve(); changed() }; read.subscribe(stop) })
  const known = display.overview
  answer = () => Response.json({ ok: false }, { status: 404 })
  await next(() => read.refresh())
  assert.deepEqual([display.overview.phase, display.overview.overview, display.overview.readAtMs, display.overview.refreshFailed], ["ready", known.overview, known.readAtMs, true])
  answer = () => Response.json({ ok: true, view: { coordinatorConversationId: "coord", threads: [], tasks: [] } })
  await next(() => read.refresh())
  assert.equal(display.overview.refreshFailed, undefined)
  answer = () => Response.json({ ok: false }, { status: 403 })
  await next(() => read.refresh())
  assert.deepEqual([display.overview.phase, display.overview.overview], ["denied", null])
})

test("a busy project still shows each good answer, then reads the newer revision, one read at a time", async t => {
  const held: Array<(response: Response) => void> = []
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => { held.push(resolve) }))
  const display = { attention: { phase: "ready", view: null }, overview: null, library: null } as any
  const read = createStudioProjectsViewRead({ scopeKey: "s", workspaceId: "w1", conversationId: "coord" } as never, display, "overview", () => true)
  const at = (registryRevision: number) => read.follow({ phase: "ready", view: { registryRevision } } as never)
  const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)) }
  const good = (index: number, mark: string) => { held[index]!(Response.json({ ok: true, view: { coordinatorConversationId: "coord", threads: [], tasks: [], mark } })); return settle() }
  at(1); read.subscribe(() => {}); await settle()
  assert.equal(held.length, 1)
  for (const [index, mark] of ["one", "two", "three"].entries()) {
    at(index + 2); at(index + 3)
    await good(index, mark)
    assert.deepEqual([display.overview.phase, display.overview.overview?.mark, held.length], ["ready", mark, index + 2], "shown, and one more read for what is newer")
  }
  await good(3, "four"); await settle()
  assert.deepEqual([display.overview.overview.mark, held.length], ["four", 4], "the newest revision was read: nothing more to ask")
  // A refusal while a read is out: its late answer does not bring the project back.
  at(9); await settle(); assert.equal(held.length, 5)
  read.follow({ phase: "denied" } as never)
  await good(4, "late")
  assert.deepEqual([display.overview.phase, display.overview.overview, held.length], ["denied", null, 5])
})

test("the list by keyboard, search and filter; it comes back where it was left, and never says nothing when it is not known", async t => {
  const many = Array.from({ length: 12 }, (_, index) => task(`Work ${index + 1}`))
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioTeamPanel as Panel} from '@/app/studio/_components/CodevalancheStudioTeamPanel';
      import {CODEVALANCHE_STUDIO_TEAM_NO_FILTER as NONE} from '@/app/studio/_components/codevalancheStudioTeamModel';
      // "2 minutes ago" follows the language kept in the settings; without them it is the browser's.
      const load=window.fetch;window.fetch=(input,init)=>String(input?.url??input).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:false,error:"settings_unavailable"},{status:503})):load(input,init);
      window.__opened=[];window.__retries=0;
      function App(){const [team,setTeam]=React.useState(null),[failed,setFailed]=React.useState(false),[stale,setStale]=React.useState(null),[filter,setFilter]=React.useState(NONE),[place,setPlace]=React.useState({top:0,row:null}),[shown,setShown]=React.useState(true);
        Object.assign(window,{__team:setTeam,__failed:setFailed,__stale:setStale,__show:setShown,__place:place});
        return <div style={{height:300,display:'flex',flexDirection:'column'}}><style>{'[data-testid=team-panel]{display:flex;flex-direction:column;min-height:0;flex:1}[data-testid=team-list]{overflow-y:auto;min-height:0;flex:1}a[data-team-row]{display:block;height:48px}.sticky{position:sticky;height:0}'}</style>
          {shown?<Panel team={team} filter={filter} onFilter={setFilter} top={place.top} row={place.row} onLeave={setPlace} failed={failed} staleSinceMs={stale} onRetry={()=>window.__retries++}
            models={[{id:'codex:gpt',label:'GPT'},{id:'claude:opus',label:'Opus'}]} modelLabel={id=>id} hrefOf={row=>'#'+row.conversationId} onOpen={(event,row)=>{event.preventDefault();window.__opened.push(row.conversationId)}}/>:null}</div>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 500, height: 400 } })
  page.setDefaultTimeout(8_000)
  const set = (name: string, value: unknown) => page.evaluate(([name, value]: any) => (window as any)[name](value), [name, value])
  const rows = () => page.locator("[data-team-row]").evaluateAll((nodes: Element[]) => nodes.map(node => node.getAttribute("data-conversation-id")))
  await page.getByTestId("team-loading").waitFor()
  await set("__failed", true)
  await page.getByTestId("team-unavailable").getByRole("button").click()
  assert.equal(await page.evaluate(() => (window as any).__retries), 1)
  assert.equal(await page.getByTestId("team-empty").count(), 0)

  await set("__team", buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [...tasks, ...many], coordinatorConversationId: "coord" }, view, running: [], coordinatorTitle: "Coordinator" } as never))
  await page.getByTestId("team-more-working").waitFor()
  await set("__stale", Date.now() - 120_000)
  await page.getByTestId("team-stale").waitFor()
  assert.ok((await rows()).length > 0, "the last known rows stay")
  await set("__stale", null)
  await page.getByTestId("team-more-working").click()
  assert.equal(await page.locator('[data-testid="team-section-working"] [data-team-row]').count(), 13)

  // By keyboard to a row, open it, leave, come back: the same row has the focus at the same place.
  await page.locator("[data-team-row]").first().focus()
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as any).__opened), ["chat-Login"])
  await page.getByTestId("team-list").evaluate((list: Element) => { list.scrollTop = 90 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await set("__show", false)
  await set("__show", true)
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-conversation-id") === "chat-Login")
  assert.equal(await page.getByTestId("team-list").evaluate((list: Element) => list.scrollTop), 90)

  // From a row that only "+N more" shows: it is there again, in view, with the focus.
  await page.getByTestId("team-more-working").click()
  await page.locator('[data-conversation-id="chat-Work 12"]').click()
  await set("__show", false)
  await set("__show", true)
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-conversation-id") === "chat-Work 12")
  assert.ok(await page.evaluate(() => { const row = document.activeElement!.getBoundingClientRect(), list = document.querySelector('[data-testid="team-list"]')!.getBoundingClientRect(); return row.top >= list.top - 1 && row.bottom <= list.bottom + 1 }))
  await page.locator('[data-conversation-id="chat-Login"]').click()
  await page.getByTestId("team-list").evaluate((list: Element) => { list.scrollTop = 90 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  // Reading further down: what changes above is counted and moves nothing; the button goes up to it.
  assert.equal(await page.getByTestId("team-new-updates").count(), 0)
  const focusedAt = () => page.evaluate(() => Math.round(document.activeElement!.getBoundingClientRect().top))
  const placed = await focusedAt()
  const moved = many.map((row: any, index) => index < 2 ? { ...row, state: "verified", ownerStatus: { group: "can_close" } } : { ...row, updatedAt: "2026-12-22T10:05:00Z" })
  await set("__team", buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [...tasks, ...moved], coordinatorConversationId: "coord" }, view, running: [], coordinatorTitle: "Coordinator" } as never))
  await page.getByTestId("team-new-updates").waitFor()
  assert.equal(await page.getByTestId("team-new-updates").innerText(), "2 new updates", "a newer time alone is not one")
  assert.equal(await focusedAt(), placed, "the row being read stays under the eyes")
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-conversation-id")), "chat-Login")
  // This page has no styles, so the button does not stay in view; bringing it there would scroll up before the press.
  await page.getByTestId("team-new-updates").evaluate((button: HTMLElement) => button.click())
  await page.getByTestId("team-new-updates").waitFor({ state: "detached" })
  assert.equal(await page.getByTestId("team-list").evaluate((list: Element) => list.scrollTop), 0)

  // At the top, under the pointer: a new row above moves nothing either, and is counted.
  const first = page.locator('[data-conversation-id="chat-Import"]'), at0 = (await first.boundingBox())!
  await page.mouse.move(at0.x + 60, at0.y + at0.height / 2)
  await set("__team", buildCodevalancheStudioTeam({ workspaceId: "w1", overview: { tasks: [...tasks, ...moved, task("Asked", { ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, state: "reported" })], coordinatorConversationId: "coord" }, view, running: [], coordinatorTitle: "Coordinator" } as never))
  await page.waitForFunction(() => document.querySelector('[data-testid="team-new-updates"]')?.textContent === "1 new update")
  assert.equal(Math.round((await first.boundingBox())!.y), Math.round(at0.y))
  await page.getByTestId("team-new-updates").evaluate((button: HTMLElement) => button.click())
  await page.getByTestId("team-new-updates").waitFor({ state: "detached" })

  await page.getByTestId("team-search").fill("plati")
  assert.deepEqual(await rows(), ["chat-Plăți"])
  await page.getByTestId("team-search").fill("nobody")
  await page.getByTestId("team-no-match").getByRole("button").click()
  await page.getByTestId("team-filter").click()
  await page.getByRole("menuitemradio", { name: "Stopped and failed" }).click()
  assert.deepEqual(await rows(), ["chat-Import", "chat-Old"])
  await page.getByTestId("team-filter").click()
  await page.getByRole("menuitemradio", { name: "Old", exact: true }).click()
  assert.deepEqual(await rows(), ["chat-Old"])
  await page.getByTestId("team-filter").click()
  assert.equal(await page.getByRole("menuitemradio", { name: "Old", exact: true }).getAttribute("aria-checked"), "true")
  await page.getByRole("menuitemradio", { name: "Any agent" }).click()
  assert.deepEqual(await rows(), ["chat-Import", "chat-Old"], "the other filters stay")
  assert.deepEqual(errors, [])
})

test("a place that cannot be written holds in this window and is announced to no other", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {useCodevalancheStudioTeamPlace as usePlace} from '@/app/studio/_components/codevalancheStudioTeamPlace';
      import {CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT as TOLD} from '@/lib/ui/codevalancheDurableRendererPreferenceEvents';
      window.__told=0;globalThis.addEventListener(TOLD,()=>window.__told++);
      function App(){const [place,change]=usePlace('w1');window.__change=change;return <p data-testid="place">{place.destination}</p>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 500, height: 400 } })
  page.setDefaultTimeout(8_000)
  const go = async (destination: string) => {
    await page.evaluate(to => (window as any).__change({ destination: to }), destination)
    await page.waitForFunction(to => document.querySelector("[data-testid=place]")?.textContent === to, destination)
    return page.evaluate(() => (window as any).__told)
  }
  await page.getByTestId("place").waitFor()
  assert.equal(await go("results"), 1)
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError") } })
  assert.equal(await go("context"), 1)
  assert.deepEqual(errors, [])
})
