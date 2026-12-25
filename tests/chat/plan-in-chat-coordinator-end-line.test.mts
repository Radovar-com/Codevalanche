import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { buildCodevalancheStudioCoordinatorWorkedLine as build, formatCodevalancheMissionDuration } from "../../app/studio/_components/codevalancheStudioCoordinatorWorkedLineModel.ts"

/**
 * Plan in chat 5.4, end line (Maintainer, 7 and 8 Dec 2026): once no agent works or waits and the Coordinator has stopped
 * writing, its conversation ends with one plain line, "Worked for 14m · Agents: 3": words only, no arrow, nothing to
 * open, no box. No line while agents still work; a mission with no recorded time says the agents only, never a
 * guessed duration; an older engine (no `work` at all) and a mission with no agents say nothing.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const counts = (over: object) => ({ verified: 0, reported: 0, stopped: 0, waiting: 0, working: 0, failed: 0, ...over })
const worker = (id: string, status: "verified" | "reported" | "stopped" | "working" | "waiting") =>
  ({ agentId: id, title: id, conversationId: `c-${id}`, attempt: 1, runId: `run_${id}`, status, proof: null, previous: [] })
const minutes = (n: number) => n * 60_000

test("5.4 end line: the work's length and the agents once the work has ended", () => {
  assert.deepEqual(build({ counts: counts({ reported: 2, stopped: 1 }), workers: [worker("a", "reported"), worker("b", "reported"), worker("c", "stopped")],
    work: { startedAtMs: 1_000, endedAtMs: 1_000 + minutes(14) } }), { durationMs: minutes(14), agents: 3 })
  assert.equal(build({ counts: counts({ reported: 1, working: 1 }), workers: [worker("a", "reported"), worker("b", "working")],
    work: { startedAtMs: 1_000, endedAtMs: 2_000 } }), null, "no line while an agent still works")
  assert.equal(build({ counts: counts({ waiting: 1 }), workers: [worker("a", "waiting")], work: { startedAtMs: 1, endedAtMs: 2 } }), null,
    "no line while an agent waits for you")
  assert.deepEqual(build({ counts: counts({ reported: 3 }), workers: [worker("a", "reported"), worker("b", "reported"), worker("c", "reported")],
    work: { startedAtMs: null, endedAtMs: null } }), { durationMs: null, agents: 3 }, "a mission with no recorded time: the agents, no duration")
  assert.equal(build({ counts: counts({ reported: 1 }), workers: [worker("a", "reported")] }), null, "an engine without `work` says nothing")
  assert.equal(build({ counts: counts({}), workers: [], work: { startedAtMs: 1, endedAtMs: 2 } }), null, "a conversation with no agents says nothing")
  assert.equal(build(null), null)
})

test("5.4 end line: a second round after a long pause counts only the time the agents worked", () => {
  assert.deepEqual(build({ counts: counts({ reported: 2 }), workers: [worker("a", "reported"), worker("b", "reported")],
    work: { startedAtMs: 0, endedAtMs: minutes(95), workedMs: minutes(3) } }), { durationMs: minutes(3), agents: 2 })
})

test("5.4 end line: the length is said in whole minutes, under a minute in seconds", () => {
  assert.equal(formatCodevalancheMissionDuration(minutes(14) + 20_000, "en"), "14m")
  assert.equal(formatCodevalancheMissionDuration(minutes(65), "en"), "1h 5m")
  assert.equal(formatCodevalancheMissionDuration(minutes(60), "en"), "1h")
  assert.equal(formatCodevalancheMissionDuration(40_000, "en"), "40s")
})

test("5.4 end line words: 'Worked for 14m · Agents: 3' in all 18 languages, and only the agents when there is no time", async () => {
  const { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_MESSAGES: messages } = await import("../../lib/localization/bundles/planInChat.ts")
  const { CODEVALANCHE_STUDIO_PLAN_IN_CHAT_LOCALE_KEYS: keys } = await import("../../lib/localization/codevalancheStudioPlanInChatLocaleKeys.ts")
  for (const key of ["studio.planInChat.missionWorkedFor", "studio.planInChat.missionAgents"] as const) {
    assert.ok((keys as readonly string[]).includes(key), key)
    for (const [locale, bundle] of Object.entries(messages)) assert.ok((bundle as Record<string, string>)[key]?.includes("{count}"), `${locale} ${key}`)
  }
  assert.equal(messages.en["studio.planInChat.missionWorkedFor"], "Worked for {duration} · Agents: {count}")
  assert.equal(messages.ro["studio.planInChat.missionWorkedFor"], "A lucrat {duration} · Agenți: {count}")
  assert.equal(Object.keys(messages).length, 18)
})

test("5.4 end line, mounted: plain words after the work ends; no arrow, nothing to click, no box", async t => {
  const { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } = await import("../_helpers/codevalancheChromiumComponentBundle.mts")
  const bundle = await buildCodevalancheChromiumBundle({ stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" }, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  }, entry: `import React from 'react';import{createRoot}from'react-dom/client';
    import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
    import{CodevalancheStudioCoordinatorWorkedLine as Line}from'@/app/studio/_components/CodevalancheStudioCoordinatorWorkedLine';
    const counts=o=>({verified:0,reported:0,stopped:0,waiting:0,working:0,failed:0,...o});
    const w=(id,status)=>({agentId:id,title:id.toUpperCase(),conversationId:'c-'+id,attempt:1,runId:'run_'+id,status,proof:null,previous:[]});
    const results={
      working:{conclusion:null,counts:counts({reported:2,working:1}),workers:[w('a','reported'),w('b','reported'),w('c','working')],work:{startedAtMs:0,endedAtMs:60000}},
      ended:{conclusion:{text:'Done',at:'x'},counts:counts({reported:3}),workers:[w('a','reported'),w('b','reported'),w('c','reported')],work:{startedAtMs:0,endedAtMs:14*60000+20000}},
      untimed:{conclusion:{text:'Done',at:'x'},counts:counts({reported:3}),workers:[w('a','reported'),w('b','reported'),w('c','reported')],work:{startedAtMs:null,endedAtMs:null}},
      olderEngine:{conclusion:{text:'Done',at:'x'},counts:counts({reported:3}),workers:[w('a','reported'),w('b','reported'),w('c','reported')]}};
    const root=createRoot(document.getElementById('root'));
    function Committed({n}){React.useEffect(()=>{window.__committed=n},[n]);return null}
    let n=0;
    window.__render=(which,running)=>{n+=1;root.render(<Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview:{ownerDecisions:{open:0,items:[]},missionResult:results[which]}}}>
      <div data-testid="end"><Line running={!!running}/></div><Committed n={n}/></Context.Provider>);return n};
    window.__render('working',false);window.__ready=true;` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 700, height: 400 } })
  const render = async (which: string, running = false) => {
    const n = await page.evaluate(([w, r]) => (window as any).__render(w, r), [which, running] as const)
    await page.waitForFunction(expected => (window as any).__committed === expected, n)
  }
  const line = page.getByTestId("coordinator-worked-line")
  const end = page.getByTestId("end")
  await page.waitForFunction(() => (window as any).__committed === 1)
  assert.equal(await line.count(), 0, "no line while an agent still works")

  await render("ended", true)
  assert.equal(await line.count(), 0, "no line while the Coordinator itself still writes")

  await render("ended")
  assert.equal((await line.innerText()).trim(), "Worked for 14m · Agents: 3")
  assert.equal(await end.locator("button, a, svg, [role=button], [aria-expanded]").count(), 0, "words only: no arrow and nothing to open")
  assert.equal(await line.evaluate(node => node.tagName), "P")
  assert.equal((await end.innerText()).trim(), "Worked for 14m · Agents: 3", "nothing else is drawn with it")
  for (const id of ["coordinator-mission-result", "coordinator-mission-result-row", "coordinator-result", "coordinator-result-proof"]) {
    assert.equal(await page.getByTestId(id).count(), 0, id)
  }

  await render("untimed")
  assert.equal((await line.innerText()).trim(), "Agents: 3", "no recorded time: the agents only")
  await render("olderEngine")
  assert.equal(await line.count(), 0, "an engine without `work` draws nothing")
  assert.deepEqual(errors, [])
})

test("5.4 end line: the Coordinator's own conversation mounts it after its last words, hidden while its turn runs", () => {
  const transcript = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTranscriptView.tsx"), "utf8")
  assert.match(transcript, /coordinatorConversation \? <CodevalancheStudioCoordinatorWorkedLine running=\{!!input\.isRunningAgent\} \/> : null/u)
  assert.ok(transcript.indexOf("<CodevalancheStudioCoordinatorWorkedLine") > transcript.indexOf("<CodevalancheStudioTranscriptTurnRows"), "after the turns")
})
