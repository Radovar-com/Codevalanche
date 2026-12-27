import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

test("journal rows share Studio's visibility listener without missing a fast hide and return", async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {CodevalancheStudioAgentTurnJournalRow as Row} from "./app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx"
      import {readCodevalancheWakeSignalStats,subscribeToCodevalancheVisibility,subscribeToCodevalancheWake} from "./lib/ui/codevalancheWakeSignal.ts"
      const root=createRoot(document.getElementById("root"))
      const handlers=new Set(), calls=[], pending=new Set()
      const wakeEvents=new Set(["online","focus","pageshow"])
      const windowHandlers=new Set()
      const listen=window.addEventListener.bind(window), unlisten=window.removeEventListener.bind(window)
      window.addEventListener=(type,fn,...args)=>{
        if(wakeEvents.has(type)) windowHandlers.add(fn)
        listen(type,fn,...args)
      }
      window.removeEventListener=(type,fn,...args)=>{
        if(wakeEvents.has(type)) windowHandlers.delete(fn)
        unlisten(type,fn,...args)
      }
      const add=document.addEventListener.bind(document), remove=document.removeEventListener.bind(document)
      document.addEventListener=(type,fn,...args)=>{
        if(type==="visibilitychange") handlers.add(fn)
        add(type,fn,...args)
      }
      document.removeEventListener=(type,fn,...args)=>{
        if(type==="visibilitychange") handlers.delete(fn)
        remove(type,fn,...args)
      }
      let wakes=0, aborted=0, peak=0, hold=true, status="active"
      window.fetch=(url,{signal})=>new Promise((resolve,reject)=>{
        calls.push([new URL(url,location.href).searchParams.get("runId"),document.visibilityState])
        const cancel=()=>{pending.delete(finish);aborted++;reject(signal.reason)}
        const finish=()=>{
          pending.delete(finish)
          signal.removeEventListener("abort",cancel)
          resolve(new Response(JSON.stringify({ok:true,summary:{status,counts:{created:1,deleted:0,modified:0,renamed:0}}})))
        }
        pending.add(finish)
        peak=Math.max(peak,pending.size)
        signal.addEventListener("abort",cancel,{once:true})
        if(!hold) finish()
      })
      window.probe={
        subscribe:()=>subscribeToCodevalancheWake(()=>{wakes++}),
        breakFirstObserver:()=>subscribeToCodevalancheVisibility(()=>{throw new Error("fixture observer failed")}),
        failures:()=>readCodevalancheWakeSignalStats().visibilityFailures,
        show:count=>flushSync(()=>root.render(Array.from({length:count},(_,i)=>
          <Row key={i} workspaceId="test" runId={'turn-'+i%6} running/>))),
        visibility:value=>{
          Object.defineProperty(document,"visibilityState",{configurable:true,value})
          document.dispatchEvent(new Event("visibilitychange"))
        },
        release:next=>{status=next;hold=false;for(const finish of [...pending]) finish()},
        hold:()=>{hold=true},
        read:()=>({listeners:handlers.size,windowListeners:windowHandlers.size,calls:[...calls],active:pending.size,aborted,peak,wakes}),
      }
    ` },
    bundle: true, charset: "utf8", write: false, metafile: true, format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "fixture-localization", setup(builder) {
      builder.onResolve({ filter: /codevalancheStudioLocalization/ }, () => ({ path: "strings", namespace: "fixture" }))
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        export const translateCodevalancheStudio=key=>key
        export const useCodevalancheStudioLocalization=()=>({translator:{formattingLocale:'en'},t:translateCodevalancheStudio})
      ` }))
    } }],
  })
  for (const source of [
    "app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx",
    "lib/ui/codevalancheWakeSignal.ts",
  ]) {
    assert.ok(Object.hasOwn(bundle.metafile.inputs, source), source)
  }
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort())
  await page.goto("http://127.0.0.1/fixture")
  await page.clock.install()
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const read = () => page.evaluate(() => (window as any).probe.read())
  const change = (state: string) => page.evaluate(value => (window as any).probe.visibility(value), state)
  const show = (count: number) => page.evaluate(n => (window as any).probe.show(n), count)
  await page.evaluate(() => {
    const p = (window as any).probe
    p.stop = p.subscribe()
    p.detach = p.breakFirstObserver()
  })
  await show(12)
  const mounted = await read()
  assert.equal(mounted.active, 2)
  assert.equal(mounted.windowListeners, 3)
  await change("hidden")
  await page.clock.runFor(10000)
  const hidden = await read()
  const failures = () => page.evaluate(() => (window as any).probe.failures())
  assert.equal(await failures(), 1, "one failed observer is counted, with no error payload")
  await page.evaluate(() => (window as any).probe.detach())
  assert.deepEqual([hidden.active, hidden.aborted, hidden.calls.length, hidden.wakes], [0, 2, 2, 0])
  await page.evaluate(() => {
    const p = (window as any).probe
    window.dispatchEvent(new Event("focus"))
    p.visibility("visible")
    p.visibility("visible")
  })
  assert.equal((await read()).wakes, 1)
  await page.evaluate(() => (window as any).probe.release("active"))
  // Two cancelled reads precede the six distinct turns resumed in batches.
  await page.waitForFunction(() => {
    const state = (window as any).probe.read()
    return state.calls.length >= 8 && state.active === 0
  })
  const resumed = await read()
  const ids = Array.from({ length: 6 }, (_, index) => "turn-" + index)
  assert.deepEqual(resumed.calls.slice(2).map(([id]: string[]) => id).sort(), ids)
  assert.equal(resumed.active, 0)
  await change("hidden")
  await page.clock.runFor(10000)
  assert.equal((await read()).calls.length, 8, "hidden rows cancel retries")
  await page.evaluate(() => (window as any).probe.stop())
  const rowsOnly = await read()
  assert.equal(rowsOnly.windowListeners, 0, "rows alone have no focus, online or pageshow handlers")
  await page.evaluate(() => (window as any).probe.hold())
  await change("visible")
  assert.equal((await read()).active, 2)
  await show(0)
  const removed = await read()
  assert.deepEqual([removed.listeners, removed.active, removed.aborted], [0, 0, 4])
  await change("hidden")
  await show(12)
  await page.clock.runFor(10000)
  assert.equal((await read()).calls.length, 10)
  await page.evaluate(() => {
    const p = (window as any).probe
    p.stop = p.subscribe()
    p.release("complete")
    p.visibility("visible")
  })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-turn-journal"]').length === 12)
  const completed = await read()
  assert.equal(completed.windowListeners, 3)
  assert.equal(completed.listeners, 1, "completed rows leave the remaining Studio subscriber alone")
  assert.deepEqual(completed.calls.slice(10).map(([id]: string[]) => id).sort(), ids)
  await page.evaluate(() => (window as any).probe.stop())
  await change("hidden")
  await change("visible")
  await page.clock.runFor(10000)
  const end = await read()
  assert.deepEqual([end.listeners, end.calls.length, end.active, end.peak, end.wakes], [0, 16, 0, 2, 2])
  assert.equal(end.windowListeners, 0)
  assert.ok(end.calls.every(([, visibility]: string[]) => visibility === "visible"))
  await show(0)
  assert.deepEqual(errors, [])
  assert.equal(await failures(), 1, "after unsubscribe no further failure is recorded")
  t.diagnostic(JSON.stringify({ mounted, rowsOnly: rowsOnly.listeners, end }))
  assert.deepEqual([mounted.listeners, rowsOnly.listeners], [1, 1])
})
