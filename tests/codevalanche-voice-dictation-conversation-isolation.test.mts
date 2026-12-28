// H-L2-03 + VERIFY-L2 N1: real panel, DOM reads after React commit, no production source patches.
// Run under heavy-lock: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/codevalanche-voice-dictation-conversation-isolation.test.mts
import assert from "node:assert/strict"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import { buildVoicePanelBundle, voicePanelEntry } from "./_helpers/repair-r09/voicePanelBundle.mts"



const SEND = 'form#codevalanche-agent-composer button[type="submit"][aria-label="studio.core.sendMessage"]'

type State = { conv: string; committed: string; prompts: Record<string, string>; runs: { conv: string; sent: string | null; lastCommittedPrompt: string }[]; refusals: unknown[]; writes: unknown[]; textarea: string | null; cancellations: number }

async function call<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([name, params]) => (globalThis as any).__v[name](...params), [method, args] as const) as Promise<T>
}

test("H-L2-03: dictation stays with its conversation and Send reads the committed draft", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const script = await buildVoicePanelBundle({ entry: voicePanelEntry() })

  async function mount() {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    t.after(async () => { await page.close() })
    // 127.0.0.1 = context sigur, deci capabilitatea microfonului (getUserMedia/AudioWorklet) e reala, ca in aplicatie.
    await page.route("http://127.0.0.1/verify", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="root"></div></body></html>' }))
    await page.goto("http://127.0.0.1/verify")
    await page.addScriptTag({ content: script })
    await page.waitForFunction(() => (globalThis as any).__v && (globalThis as any).__v.enabled('[data-testid="composer-voice-record"]'), undefined, { timeout: 15000 })
    return { page, errors }
  }
  async function record(page: Page) {
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForSelector('[data-testid="composer-voice-record"][data-voice-phase="recording"]')
    await call(page, "speech")
  }
  async function switchTo(page: Page, conv: string) {
    await call(page, "switchTo", conv)
    await page.waitForFunction((target) => document.querySelector('[data-testid="conv-marker"]')?.getAttribute("data-conv") === target, conv)
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  async function settle(page: Page, prompt: string, conversation = "conv-A", runs = 0) {
    await page.waitForFunction(({ prompt, conversation, runs }) => {
      const state = (globalThis as any).__v.read()
      return state.prompts[conversation] === prompt
        && state.runs.length === runs
        && document.querySelector('[data-testid="composer-voice-record"]')?.getAttribute("data-voice-phase") === "idle"
    }, { prompt, conversation, runs })
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    return call<State>(page, "read")
  }

  await t.test("control C1: Stop, fara schimbare -> dictarea intra in draftul lui A", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await call(page, "resolve", "and the spoken rest")
    const state = await settle(page, "A typed and the spoken rest", "conv-A", 0)
    t.diagnostic(`C1 observat: ${JSON.stringify({ prompts: state.prompts, textarea: state.textarea, runs: state.runs })}`)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-A"], "A typed and the spoken rest")
    assert.equal(state.prompts["conv-B"], "B typed")
  })

  await t.test("control C2: Send cat inregistreaza, fara schimbare -> se trimite din A, cu dictarea", async () => {
    const { page, errors } = await mount()
    assert.equal(await call(page, "enabled", SEND), true, "Send trebuie sa fie activ (draftul A are text)")
    await record(page)
    await call(page, "click", SEND)
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await call(page, "resolve", "and the spoken rest")
    const state = await settle(page, "A typed and the spoken rest", "conv-A", 1)
    t.diagnostic(`C2 observat: ${JSON.stringify({ prompts: state.prompts, textarea: state.textarea, runs: state.runs })}`)
    assert.deepEqual(errors, [])
    assert.equal(state.runs.length, 1, `o singura trimitere: ${JSON.stringify(state.runs)}`)
    assert.equal(state.runs[0]!.conv, "conv-A")
    assert.equal(state.runs[0]!.sent, "A typed and the spoken rest", `textul trimis din A nu contine dictarea: ${JSON.stringify(state.runs[0])}`)
  })

  await t.test("R1: Send in A cat inregistreaza, apoi trecere la B cat transcrie -> NIMIC nu pleaca din B", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", SEND)
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await switchTo(page, "conv-B")
    await call(page, "resolve", "delete the staging database")
    const state = await settle(page, "A typed delete the staging database", "conv-A", 0)
    t.diagnostic(`R1 observat: ${JSON.stringify({ conv: state.conv, prompts: state.prompts, textarea: state.textarea, runs: state.runs, writes: state.writes })}`)
    assert.deepEqual(errors, [])
    const fromB = state.runs.filter((run) => run.conv === "conv-B")
    assert.deepEqual(fromB, [], `un mesaj a fost TRIMIS din conversatia B dupa Send apasat in A: ${JSON.stringify(state.runs)}`)
  })

  await t.test("R2: Stop in A, trecere la B cat transcrie -> draftul lui B ramane neatins", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await switchTo(page, "conv-B")
    await call(page, "resolve", "dictated while A was open")
    const state = await settle(page, "A typed dictated while A was open", "conv-A", 0)
    t.diagnostic(`R2 observat: ${JSON.stringify({ conv: state.conv, prompts: state.prompts, textarea: state.textarea, writes: state.writes })}`)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-B"], "B typed", `draftul lui B a primit dictarea din A: ${JSON.stringify(state.prompts)}`)
    assert.equal(state.prompts["conv-A"], "A typed dictated while A was open",
      "the originating draft must retain the user's dictated words after navigation")
  })

  await t.test("R3: Send in A, trecere la o conversatie E cu draft GOL -> nimic nu pleaca din E", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", SEND)
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await switchTo(page, "conv-E")
    await call(page, "resolve", "deploy to production")
    const state = await settle(page, "A typed deploy to production", "conv-A", 0)
    t.diagnostic(`R3 observat: ${JSON.stringify({ conv: state.conv, prompts: state.prompts, textarea: state.textarea, runs: state.runs, refusals: state.refusals })}`)
    assert.deepEqual(errors, [])
    assert.deepEqual(state.runs.filter((run) => run.conv === "conv-E"), [], `trimis din E: ${JSON.stringify(state.runs)}`)
  })

  await t.test("A → B → A during transcription preserves words without replaying Send", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", SEND)
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await switchTo(page, "conv-B")
    await switchTo(page, "conv-A")
    await call(page, "resolve", "spoken before navigation")
    const state = await settle(page, "A typed spoken before navigation", "conv-A", 0)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-A"], "A typed spoken before navigation")
    assert.deepEqual(state.runs, [])
  })

  await t.test("typing while transcription is pending survives the append", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await page.locator("form#codevalanche-agent-composer textarea").fill("new typed words")
    await call(page, "resolve", "then spoken words")
    const state = await settle(page, "new typed words then spoken words", "conv-A", 0)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-A"], "new typed words then spoken words")
    assert.deepEqual(state.runs, [])
  })

  await t.test("its own materialization keeps the recording on the new real conversation", async () => {
    const { page, errors } = await mount()
    await record(page)
    await call(page, "materialize", "conv-new")
    await page.waitForFunction(() => document.querySelector('[data-testid="conv-marker"]')?.getAttribute("data-conv") === "conv-new")
    await call(page, "click", '[data-testid="composer-voice-record"]')
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await call(page, "resolve", "spoken followup")
    const state = await settle(page, "spoken followup", "conv-new", 0)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-new"], "spoken followup")
    assert.equal(state.prompts["conv-A"], "A typed")
    assert.deepEqual(state.runs, [])
  })

  await t.test("navigation during a live capture finishes A automatically and keeps B untouched", async () => {
    const { page, errors } = await mount()
    await record(page)
    await switchTo(page, "conv-B")
    await page.waitForFunction(() => (globalThis as any).__v.pendingCount() === 1)
    await call(page, "resolve", "captured before navigation")
    const state = await settle(page, "A typed captured before navigation", "conv-A", 0)
    assert.deepEqual(errors, [])
    assert.equal(state.prompts["conv-A"], "A typed captured before navigation")
    assert.equal(state.prompts["conv-B"], "B typed")
    assert.deepEqual(state.runs, [])
  })
})

test("Coordinator Voice submits from the real panel without writing to the textarea or borrowing its file", async t => {
  const script = await buildVoicePanelBundle({ entry: voicePanelEntry(), coordinator: true })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", e => errors.push(e.message))
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("https://voice.invalid/")
  await page.evaluate(() => { (globalThis as any).__fileDraft = true })
  await page.addScriptTag({ content: script })
  await page.waitForFunction(() => !!(globalThis as any).__say && !!document.querySelector("#codevalanche-agent-composer textarea"), undefined, { timeout: 5000 }).catch(() => assert.fail(JSON.stringify(errors)))
  const result = await page.evaluate(async () => {
    const host = globalThis as any
    const say = host.__say
    const first = await say(" Spoken only ")
    const before = host.__v.read()
    host.__v.switchTo("conv-B")
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { before, first, late: await say("Late words"), after: host.__v.read() }
  })
  assert.equal(result.first, "accepted", JSON.stringify({ result, errors }))
  assert.equal(result.before.textarea, "A typed")
  assert.deepEqual(result.before.runs, [{ workspaceId: "ws", conversationId: "conv-A", body: "Spoken only" }])
  assert.equal(result.late, "refused")
  assert.equal(result.after.textarea, "B typed")
  assert.deepEqual(result.after.writes, [])
  assert.deepEqual(result.after.runs, result.before.runs)
  assert.deepEqual(errors, [])
})
