import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import type { Browser } from "@playwright/test"
import { openCodevalancheChromiumBundle } from "./codevalancheChromiumComponentBundle.mts"
import manifest from "../../lib/generated/contracts/agent-message/manifest.json" with { type: "json" }

// The released and regenerated windows use revision 2. Only A needs an override.
const oldWire = "fb6794988e7654e7a575459d03878c01570e81dd8503690b3b2124e744a52097"
const passthrough = (name: string) => "exports." + name + "=({children})=>children"
export function windowContractStubs(wire: string): Record<string, string> {
  return {
    ...(wire === oldWire ? {
      "lib/generated/contracts/agent-message/manifest": "module.exports=" + JSON.stringify({ ...manifest, wireSha256: oldWire }),
    } : {}),
    "app/_components/GlobalProviders": passthrough("GlobalProviders"),
    "lib/theme-provider": passthrough("ThemeProvider"),
    "desktop/studio-static/components/StaticStudioBootstrapProvider": passthrough("StaticStudioBootstrapProvider"),
    "desktop/studio-static/components/StaticStudioHistoryNavigation": passthrough("StaticStudioHistoryNavigation"),
    "desktop/studio-static/components/StaticStudioRendererPreferencesGate": passthrough("StaticStudioRendererPreferencesGate"),
  }
}

// Install the fake transport beneath the real provider's fetch wrapper. Its
// headers, the choice to retry, draft writes, restoration and Send belong to
// production code. Unrelated requests still use the worker panel fixture.
export const windowContractEntry = `
  import { StaticApplicationProviders } from '@/desktop/studio-static/components/StaticApplicationProviders'
  import { runCodevalancheRestartWithIntent } from '@/app/studio/_components/codevalancheStudioRestartGateModel'
  const panelFetch = window.fetch
  window.__submitted = 0
  document.addEventListener('submit', () => window.__submitted++, true)
  window.__transportStages = []
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href)
    // The durable read belongs to the same synthetic owner in both fresh contexts.
    if (url.pathname === '/api/codevalanche/auth/session') return Response.json({ ok: true, session: subject })
    if (!url.pathname.startsWith('/api/codevalanche-desktop/agent/') &&
        url.pathname !== '/api/codevalanche/workspaces/workspace-fixture/studio-ui-state') return panelFetch(input, init)
    const request = new Request(input, init)
    const tracked = url.pathname.endsWith('/agent/runs') && request.method === 'POST'
    if (tracked) window.__transportStages.push("request")
    const text = request.body ? await request.text() : undefined
    if (tracked) window.__transportStages.push("read")
    const reply = await window.__engine({
      path: url.pathname, method: request.method, body: text ? JSON.parse(text) : null,
      marker: request.headers.get('x-codevalanche-message-contract'),
      wire: request.headers.get('x-codevalanche-message-contract-fingerprint'),
    })
    if (tracked) window.__transportStages.push(reply?.status ?? "panel")
    if (reply?.status === 409 && url.pathname === '/api/codevalanche-desktop/agent/runs' && request.method === 'POST')
      window.__refusedSend = true
    if (reply?.status === 200 && request.method === 'GET' && url.pathname.endsWith('/studio-ui-state'))
      window.__draftRead = url.searchParams.get('conversationId')
    if (reply?.status === 200 && request.method === 'PATCH' && url.pathname.endsWith('/studio-ui-state'))
      window.__writtenDraft = reply.json.composerDrafts.coordinator?.body
    if (!reply) return panelFetch(url.pathname + url.search, { method: request.method, body: text })
    if (reply.status === 204) return new Response(null, reply)
    return Response.json(reply.json, {status:reply.status})
  }
  window.__refusedRestart = () => runCodevalancheRestartWithIntent({
    verdict: 'confirmed', kind: 'update', restart: async () => ({ok:false}), refused: response => !response.ok,
  })
`

type Draft = { body: string; updatedAt: string }
type Call = {
  path: string; method: string; marker: string | null; wire: string | null
  body: { conversationId?: string; composerDraft?: Draft | null; acceptedPrompt?: string; reason?: string } | null
}

export async function prepareStaleWindow(t: TestContext, browser: Browser, bundle: (wire: string) => Promise<string>, queueRecovery = false) {
  const agent = "/api/codevalanche-desktop/agent/"
  const current = manifest.wireSha256
  const revision = String(manifest.revision)
  const markerA = revision + ".generation-a"
  const markerB = revision + ".generation-b"
  const message = "Review the draft after updating. Și păstrează diacriticele."
  assert.notEqual(current, oldWire)
  let engine = { marker: markerA, wire: oldWire }
  const drafts = new Map<string, Draft>()
  const negotiations: Call[] = []
  const attempts: Call[] = []
  const observations: string[] = []
  const restarts: Call[] = []
  let restored = false
  function reply(call: Call, windowWire: string) {
    const { path, body, marker, wire, method } = call
    const generation = marker === markerA ? "A" : marker === markerB ? "B" : marker === null ? "-" : "revision"
    const tag = path === agent + "runs" ? "runs" : path.slice(path.lastIndexOf("/") + 1)
    const detail = path.endsWith("/studio-ui-state") && method === "PATCH"
      ? " words=" + (body?.composerDraft?.body === message) : ""
    observations.push(method + " " + tag + " " + generation + detail)
    if (path.endsWith("/studio-ui-state")) {
      if (method === "PATCH" && body?.conversationId && "composerDraft" in body) {
        if (body.composerDraft) drafts.set(body.conversationId, body.composerDraft)
        else drafts.delete(body.conversationId)
      }
      if (method === "GET" && windowWire === current && drafts.get("coordinator")?.body === message) restored = true
      return { status: 200, json: { ok: true, composerDrafts: Object.fromEntries(drafts) } }
    }
    const refused = { status: 409, json: { ok: false, error: "This Studio window is incompatible with the engine. Restart Codevalanche." } }
    if (path === agent + "message-contract") {
      negotiations.push(call)
      if (method !== "GET" || marker !== revision || wire !== engine.wire) return refused
      return { status: 204, headers: {
        "x-codevalanche-message-contract": engine.marker,
        "x-codevalanche-message-contract-fingerprint": engine.wire,
      } }
    }
    if (path === agent + "restart-intent") {
      restarts.push(call)
      return { status: 200, json: method === "POST" ? { ok: true, runs: 1 } : { ok: true } }
    }
    if (method === "POST" && path === agent + "runs") attempts.push(call)
    if ((path === agent + "runs" || path.startsWith(agent + "runs/") || path === agent + "admissions/receipt")
      && marker !== engine.marker) return refused
    if (path === agent + "admissions/receipt") return { status: 200, json: { ok: true, status: "not_found" } }
    return null
  }

  async function open(wire: string) {
    // Separate browser storage. The new composer can recover only what reached the engine.
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    t.after(() => context.close())
    await context.route("**/*", route => route.abort())
    const page = await context.newPage()
    await page.exposeFunction("__engine", (call: Call) => reply(call, wire))
    await page.addInitScript(recovery => {
      // The desktop stream flag is sampled at module load, before React mounts.
      if (recovery) Reflect.set(window, "codevalancheDesktop", { enabled: true, source: "local-sidecar", platform: "windows" })
      Reflect.set(window, "__fixtureConfig", { boundSend: true, windowTransition: true, showCreationErrors: recovery })
    }, queueRecovery)
    await page.route("**/codevalanche-mark-light.svg", route => route.fulfill({ path: "public/codevalanche-mark-light.svg" }))
    await page.route("**/companions/*.png", route => route.fulfill({ status: 204 }))
    const { errors } = await openCodevalancheChromiumBundle(t, await bundle(wire), { page, origin: "http://127.0.0.1:45117" })
    await page.waitForFunction(() => (window as any).__panels?.coordinator?.nativePermissionPolicyReady)
    const composer = page.getByTestId("composer-coordinator")
    const editor = composer.locator("textarea[aria-haspopup=listbox]")
    const send = () => composer.locator("button[type=submit]").click()
    const state = () => page.evaluate(expected => {
      const w = window as any
      const panel = w.__panels.coordinator
      const box = document.querySelector<HTMLTextAreaElement>('[data-testid="composer-coordinator"] textarea[aria-haspopup=listbox]')
      return {
        submitted: w.__submitted,
        draftRead: w.__draftRead === "coordinator",
        queue: w.__requests.filter((r: any) => r.url.includes("/prompt-queue")).map((r: any) => r.body?.kind ?? r.method).slice(-8),
        transport: w.__transportStages,
        refused: !!w.__refusedSend,
        pending: panel?.isPendingInitialStartNow(),
        running: panel?.isRunningAgent,
        submitting: panel?.isSubmittingPrompt,
        status: panel?.desktopAgentProjection?.status,
        policyReady: panel?.nativePermissionPolicyReady,
        models: panel?.chatModelsStatus,
        kept: box?.value === expected,
        stored: w.__readStoredDraft("coordinator")?.body === expected,
        prompt: panel?.agentPrompt === expected,
        button: document.querySelector<HTMLButtonElement>('[data-testid="composer-coordinator"] button[type=submit]')?.disabled,
        dialogs: document.querySelectorAll('[role="dialog"]').length,
        errors: w.__errors.length,
        fallbackPosts: w.__requests.filter((r: { method: string; url: string }) =>
          r.method === "POST" && r.url.endsWith("/agent/runs")).length,
      }
    }, message)
    const diagnose = async (stage: string, cause: unknown): Promise<never> => {
      const observed = { stage, screen: await state(), attempts: attempts.length,
        saved: drafts.get("coordinator")?.body === message, pageErrors: errors.length,
        recent: observations.slice(-24) }
      throw new Error("Studio transition: " + JSON.stringify(observed), { cause })
    }
    return { page, editor, send, errors, diagnose }
  }

  const a = await open(oldWire)
  await a.page.waitForFunction(() => (window as any).__draftRead === "coordinator")
    .catch(cause => a.diagnose("initial draft read", cause))
  await a.editor.fill(message)
  await a.page.waitForFunction(text => (window as any).__writtenDraft === text, message)
    .catch(cause => a.diagnose("initial draft write", cause))
  const replaceEngine = () => { engine = { marker: markerB, wire: current } }
  return { a, open, current, revision, markerA, markerB, message, drafts, attempts, negotiations, restarts, replaceEngine,
    get restored() { return restored } }
}

export async function exerciseMessageWindowTransition(t: TestContext, browser: Browser, bundle: (wire: string) => Promise<string>) {
  const transition = await prepareStaleWindow(t, browser, bundle)
  const { a, open, current, revision, markerA, markerB, message, drafts, attempts, negotiations, restarts, replaceEngine } = transition
  await a.page.evaluate(() => (window as any).__refusedRestart())
  assert.deepEqual(restarts.map(row => [row.method, row.marker, row.body?.reason]), [
    ["POST", null, "update"], ["DELETE", null, undefined],
  ])
  replaceEngine()
  await a.send()
  await a.page.waitForFunction(() => {
    const panel = (window as any).__panels.coordinator
    return (window as any).__refusedSend && !panel.isPendingInitialStartNow() && !panel.isRunningAgent
  }).catch(cause => a.diagnose("refused send settlement", cause))
  await a.page.waitForFunction(text => document.querySelector<HTMLTextAreaElement>("textarea[aria-haspopup=listbox]")?.value === text, message)
    .catch(cause => a.diagnose("refused draft", cause))
  assert.deepEqual(attempts.map(call => [call.marker, call.body?.acceptedPrompt]), [[markerA, message]])
  // A refused start has no run to pause the queue on the engine's behalf.
  const intents = await a.page.evaluate(() => (window as any).__requests
    .filter((r: any) => r.url.endsWith("/prompt-queue") && r.method === "POST")
    .map((r: any) => [r.body.kind, r.body.conversationId, r.body.expectedGeneration, r.body.expectedSequence]))
  assert.deepEqual(intents, [["pause", "coordinator", "pqg_fixture", 0]])
  assert.equal(await a.editor.inputValue(), message)
  assert.equal(drafts.get("coordinator")?.body, message)
  assert.deepEqual(a.errors, [])
  await a.page.close()

  const b = await open(current)
  await b.page.waitForFunction(text => document.querySelector<HTMLTextAreaElement>("textarea[aria-haspopup=listbox]")?.value === text, message)
    .catch(cause => b.diagnose("reopened draft", cause))
  const { restored } = transition
  assert.ok(restored)
  assert.equal(await b.page.evaluate(() => (window as any).__draftRead), "coordinator")
  assert.equal(await b.editor.inputValue(), message)
  assert.deepEqual(negotiations.map(row => [row.marker, row.wire]), [[revision, oldWire], [revision, current]])
  assert.equal(attempts.length, 1, "opening Studio must not resubmit a refused message")
  await b.send()
  await b.page.waitForFunction(() => (window as any).__panels.coordinator.desktopAgentProjection?.status === "running_external_agent")
    .catch(cause => b.diagnose("fresh send", cause))
  await b.page.evaluate(() => (window as any).__finishBoundSend())
  await b.page.waitForFunction(() => (window as any).__panels.coordinator.desktopAgentProjection?.nativeRunStatus === "finished")
    .catch(cause => b.diagnose("fresh send finish", cause))
  assert.deepEqual(attempts.map(call => [call.marker, call.body?.acceptedPrompt]), [[markerA, message], [markerB, message]])
  assert.deepEqual(b.errors, [])
}
