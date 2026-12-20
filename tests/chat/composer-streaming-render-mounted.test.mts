import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { panelEntrySource } from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"

// Mount the same panel and Stop provider as Studio. Only the host data and callbacks are synthetic.
const panel = `
  const React = require("react")
  const { TooltipProvider } = require("@/components/ui/tooltip")
  const { AgentChatBlockingSlotProvider } = require("@/app/studio/_components/containers/agentChatBlockingSlot")
  const { CodevalancheStudioChatPanel } = require("@/app/studio/_components/CodevalancheStudioChatPanel")
  const { AgentChatStopPresentation } = require("@/app/studio/_components/containers/agentChatStopRunActions")
  const conversation = { id: "conv-B", workspaceId: "ws", entries: Array.from({ length: 1000 }, (_, i) => ({
    id: "entry-" + i, kind: i % 2 ? "agent" : "user", title: i % 2 ? "Assistant" : "You",
    body: "Message " + i + " with **formatting** and details.", createdAt: new Date(Date.UTC(2026,9,1)+i*1000).toISOString(),
    relatedId: null, status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
  })) }
  const {createInitialStudioChatPlanState} = require("@/app/studio/_state/studioReducer")
  const runPlan = createInitialStudioChatPlanState()
  window.stops = []
  exports.CodevalancheStudioChatPanel = props => {
    const [revision, advance] = React.useReducer(n => n + 1, 0)
    const active = props.conversationId === "conv-B"
    const body = "Streaming answer " + "fragment ".repeat(revision) + "part-" + revision
    const stop = async () => { window.stops.push([props.conversationId, revision]) }
    React.useLayoutEffect(() => {
      window.advance = advance
      window.revision = revision
    })
    const entry = { id: "live-answer", role: "assistant", title: "Assistant", body,
      createdAt: "2026-10-25T00:00:00Z", modelId: "fixture", status: "responding" }
    return React.createElement(TooltipProvider, null, React.createElement(AgentChatBlockingSlotProvider, null,
      React.createElement(AgentChatStopPresentation, { stop, feedbackRunId: null },
        React.createElement(CodevalancheStudioChatPanel, {
          ...props, conversation: active ? conversation : { id: props.conversationId, workspaceId: "ws", entries: [] },
          runPlan, isRunningAgent: active, localEntries: active ? [entry] : [],
          selectedChatModel: { ...props.selectedChatModel, harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }] },
          desktopAgentProjection: active ? { runId: "run", status: "running", assistantMessage: body, childActivities: [] } : null,
          onStopAgentRun: () => stop(),
        }))))
  }
`
async function bundle() {
  return buildCodevalancheChromiumBundle({
    entry: panelEntrySource({initialConversation:"conv-B"}),
    stubsBySpec: {
      panel,
      "next/dynamic": `const React=require("react"); module.exports = load => {
        const View=React.lazy(()=>load().then(value=>({default:value.default || value})))
        return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(View,props))
      }`,
      "next/navigation":"exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "next/link":"module.exports=props=>require('react').createElement('a',props);",
      "mermaid":"exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams')}};",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB +
        'translator.has = key => COPY[key] !== undefined;',
    }
  })
}

// As in astra118-chat-performance, count committed work. Identify the visual row by its DOM root
// because the Studio adapter and the shared view export the same function name.
const counters = `
  window.counts = { row: 0, field: 0, stop: 0, composer: 0 }
  function walk(fiber) {
    for (let child = fiber.child; child; child = child.sibling) {
      const previous = child.alternate
      if (child.memoizedProps?.["data-testid"] === "codevalanche-composer-editor-row" && child.tag === 5 &&
          previous?.memoizedProps !== child.memoizedProps) window.counts.row++
      if ((!previous || (child.flags & 1)) && [0, 11, 15].includes(child.tag)) {
        const name = child.type?.name
        if (name === "CodevalancheStudioComposerTextarea") window.counts.field++
        if (name === "ComposerStopButton") window.counts.stop++
        if (name === "CodevalancheStudioChatComposerView") window.counts.composer++
      }
      if (!previous || child.child !== previous.child) walk(child)
    }
  }
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject() { return 1 }, checkDCE() {},
    onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, setStrictMode() {},
    onCommitFiberRoot(_, root) { walk(root.current) }
  };
`

interface Host extends Window {
  counts: { row: number, field: number, stop: number, composer: number }
  advance(): void
  revision: number
  samples: number[]
  stops: [string, number][]
  __panel: {
    switchTo(id: string): void
    read(): { prompts: Record<string, string>, runs: unknown[], errors: string[] }
  }
}

test("streaming in a long chat leaves the editor free for typing", async t => {
  const script = await bundle()
  const css = await motionRegressionCss()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.stack?.slice(0,350) || error.message))
  await page.route("**/*", route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="en"><body><div id="root" data-studio-viewport style="height:100vh"></div></body></html>' })
    : route.fulfill({ json: { ok: true, settings: {}, actions: [], available: [] } }))
  await page.goto("https://stream.test/")
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: counters + script })
  const box = page.locator("form textarea").first()
  const stop = page.locator("button").filter({ has: page.getByTestId("composer-stop-mark") })
  await stop.waitFor()
  const read = () => page.evaluate(() => (window as unknown as Host).__panel.read())
  const measure = async () => page.evaluate(() => {
    const w = window as unknown as Host
    const result = w.counts
    w.counts = { row: 0, field: 0, stop: 0, composer: 0 }
    return result
  })
  const waitForAnswer = (revision: number) => page.waitForFunction(n =>
    document.querySelector('[data-message-id="live-answer"]')?.textContent?.includes("part-" + n), revision)
  const advance = async () => {
    const revision = await page.evaluate(() => {
      const w = window as unknown as Host
      w.advance()
      return w.revision + 1
    })
    await waitForAnswer(revision)
  }
  await advance()
  await measure()
  const events = 20
  for (let i = 0; i < events; i++) await advance()
  const empty = await measure()

  // One new answer fragment during each real keystroke. Record keydown to the first
  // animation frame that sees the new character in both the DOM and the draft.
  await box.focus()
  await box.evaluate(el => {
    const w = window as unknown as Host
    const input = el as HTMLTextAreaElement
    w.samples = []
    input.addEventListener("keydown", function capture(event) {
      if (event.key.length !== 1) return
      const start = performance.now()
      const expected = input.value + event.key
      w.advance()
      requestAnimationFrame(() => {
        if (input.value === expected && w.__panel.read().prompts["conv-B"] === expected) {
          w.samples.push(performance.now() - start)
        }
      })
    })
  })
  const draft = "abcdefghi0123456789"
  for (let i = 0; i < draft.length; i++) {
    await page.keyboard.press(draft[i])
    await waitForAnswer(events + i + 2)
    await page.waitForFunction(n => (window as unknown as Host).samples.length === n, i + 1)
  }
  const typing = await measure()
  const samples = await page.evaluate(() => (window as unknown as Host).samples)
  assert.equal(await box.inputValue(), draft)
  await box.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(2, 6, "backward"))
  await measure()
  for (let i = 0; i < events; i++) await advance()
  const selected = await measure()
  t.diagnostic(JSON.stringify({ events, empty, typing, selected, samples }))
  assert.deepEqual(await box.evaluate(el => {
    const input = el as HTMLTextAreaElement
    return [input.selectionStart, input.selectionEnd, input.selectionDirection]
  }), [2, 6, "backward"])

  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 })
  await advance()
  for (const [isComposing, keyCode] of [[true, 13], [false, 229]] as const) {
    await box.dispatchEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing, keyCode })
  }
  await cdp.send("Input.insertText", { text: "日" })
  const composed = "ab日" + draft.slice(6)
  assert.equal(await box.inputValue(), composed)
  assert.deepEqual((await read()).runs, [])
  const switchTo = async (id: string) => {
    await page.evaluate(conv => (window as unknown as Host).__panel.switchTo(conv), id)
    await page.locator('[data-conv="' + id + '"]').waitFor({ state: "attached" })
  }
  await switchTo("conv-C")
  assert.equal(await box.inputValue(), "")
  await box.fill("second draft")
  await switchTo("conv-B")
  assert.equal(await box.inputValue(), composed)
  assert.equal((await read()).prompts["conv-C"], "second draft")
  await box.fill("")
  await advance()
  await stop.click()
  const { stops, revision } = await page.evaluate(() => {
    const { stops, revision } = window as unknown as Host
    return { stops, revision }
  })
  assert.deepEqual(stops, [["conv-B", revision]])
  assert.deepEqual((await read()).errors, [])
  assert.deepEqual(errors, [])
  assert.ok(empty.composer >= events && selected.composer >= events)
  assert.ok(empty.stop >= events, "visible Stop sees each run update")
  assert.equal(selected.stop, 0)
  assert.equal(typing.field, draft.length)
  assert.equal(typing.row, draft.length)
  assert.equal(empty.row + selected.row, 0)
  assert.equal(empty.field + selected.field, 0)
})
