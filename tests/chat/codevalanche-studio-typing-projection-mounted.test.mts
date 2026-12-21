import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { chromium } from "@playwright/test"
import ts from "typescript"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_TEST_REPO_ROOT,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { panelEntrySource } from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"

/**
 * Verifies in the real mounted CodevalancheStudioChatPanel + real composer textarea:
 * 1. Typing 20 keys while an agent is responding WITH pendingPrompt active must perform
 *    0 redundant useChatTranscriptProjection recalculations (not 20+ / 50+ scans over
 *    all 1,000 messages) and show every typed character immediately.
 * 2. Interleaved typing + streaming updates (20 pairs) must run projection only for the
 *    20 agent updates (not 40).
 * 3. Preserves pending prompt bubble without duplicates, live streaming reply, Stop,
 *    queued prompt edit, resume, and conversation switch.
 */

function buildInstrumentedProjectionStub(): string {
  const src = readFileSync(
    path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/containers/codevalancheStudioConversationProjection.ts"),
    "utf8",
  )
    .replaceAll("./codevalancheDesktopAgentRunStorage.ts", "@/app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts")
    .replaceAll("./codevalancheStudioSteerSegments.ts", "@/app/studio/_components/containers/codevalancheStudioSteerSegments.ts")
  const js = ts.transpileModule(src, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "codevalancheStudioConversationProjection.ts",
  }).outputText
  return `
    ${js}
    const __origProject = exports.projectCodevalancheStudioConversationReadModel;
    exports.projectCodevalancheStudioConversationReadModel = function instrumentedProject(...args) {
      const t0 = performance.now();
      const out = __origProject.apply(this, args);
      const dt = performance.now() - t0;
      if (globalThis.__typingDiag && globalThis.__typingDiag.recording) {
        globalThis.__typingDiag.projectionCalls += 1;
        globalThis.__typingDiag.projectionTimesMs.push(dt);
      }
      return out;
    };
  `
}

function makePanelWrapper(messageCount: number, withPendingPrompt: boolean): string {
  return `
    const React = require("react")
    const { TooltipProvider } = require("@/components/ui/tooltip")
    const { AgentChatBlockingSlotProvider } = require("@/app/studio/_components/containers/agentChatBlockingSlot")
    const { CodevalancheStudioChatPanel } = require("@/app/studio/_components/CodevalancheStudioChatPanel")
    const { AgentChatStopPresentation } = require("@/app/studio/_components/containers/agentChatStopRunActions")
    const conversation = { id: "conv-B", workspaceId: "ws", entries: Array.from({ length: ${messageCount} }, (_, i) => ({
      id: "entry-" + i, kind: i % 2 ? "agent" : "user", title: i % 2 ? "Assistant" : "You",
      body: "Message " + i + " with **formatting** and details.",
      createdAt: new Date(Date.UTC(2026, 9, 1) + i * 1000).toISOString(),
      relatedId: "run-hist-" + Math.floor(i / 2), status: "success",
      changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
    })) }
    const { createInitialStudioChatPlanState } = require("@/app/studio/_state/studioReducer")
    const runPlan = createInitialStudioChatPlanState()
    const stablePendingAttachments = []
    window.__stops = []
    window.__queueEdits = []
    exports.CodevalancheStudioChatPanel = props => {
      const [revision, advance] = React.useReducer(n => n + 1, 0)
      const [runningOverride, setRunningOverride] = React.useState(true)
      const [queuedPrompts, setQueuedPrompts] = React.useState([])
      const active = props.conversationId === "conv-B" && runningOverride
      const body = "Streaming answer " + "fragment ".repeat(revision) + "part-" + revision
      const stop = React.useCallback(async () => {
        window.__stops.push([props.conversationId, revision])
        setRunningOverride(false)
      }, [props.conversationId, revision])
      React.useLayoutEffect(() => {
        window.advance = advance
        window.revision = revision
        window.setRunningOverride = setRunningOverride
        window.setQueuedPrompts = setQueuedPrompts
      })
      const localEntries = React.useMemo(() => active ? [{
        id: "live-answer", role: "assistant", title: "Assistant", body,
        createdAt: "2026-10-25T00:00:00Z", modelId: "fixture", runId: "run-live", status: "responding",
      }] : [], [active, body])
      const desktopAgentProjection = React.useMemo(() => active ? {
        runId: "run-live", status: "running", assistantMessage: body, childActivities: [],
      } : null, [active, body])
      const selectedChatModel = React.useMemo(() => ({
        ...props.selectedChatModel,
        harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }],
      }), [props.selectedChatModel])
      const onEditQueuedPrompt = React.useCallback((id) => {
        window.__queueEdits.push(id)
      }, [])
      return React.createElement(TooltipProvider, null, React.createElement(AgentChatBlockingSlotProvider, null,
        React.createElement(AgentChatStopPresentation, { stop, feedbackRunId: null },
          React.createElement(CodevalancheStudioChatPanel, {
            ...props,
            conversation: props.conversationId === "conv-B" ? conversation : { id: props.conversationId, workspaceId: "ws", entries: [] },
            runPlan,
            isRunningAgent: active,
            pendingPrompt: ${withPendingPrompt ? 'active ? "UNIQUE_PENDING_PROMPT_TEXT" : null' : "null"},
            pendingPromptCreatedAt: ${withPendingPrompt ? 'active ? "2026-10-25T00:00:00.000Z" : null' : "null"},
            pendingPromptAttachments: stablePendingAttachments,
            queuedPrompts,
            onEditQueuedPrompt,
            localEntries,
            selectedChatModel,
            desktopAgentProjection,
            onStopAgentRun: stop,
          }))))
    }
  `
}

async function runScenario(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  css: string,
  projectionStub: string,
  messageCount: number,
  withPendingPrompt: boolean,
) {
  const script = await buildCodevalancheChromiumBundle({
    entry: panelEntrySource({ initialConversation: "conv-B" }),
    stubsBySpec: {
      panel: makePanelWrapper(messageCount, withPendingPrompt),
      "next/dynamic": `const React=require("react"); module.exports = load => {
        const View=React.lazy(()=>load().then(value=>({default:value.default || value})))
        return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(View,props))
      }`,
      "next/navigation": "exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "next/link": "module.exports=props=>require('react').createElement('a',props);",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams')}};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB +
        'translator.has = key => COPY[key] !== undefined;',
      "app/studio/_components/containers/codevalancheStudioConversationProjection": projectionStub,
    },
  })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(String(e?.message ?? e)))
  await page.route("**/*", (route) => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="en"><body><div id="root" data-studio-viewport style="height:100vh"></div></body></html>' })
    : route.fulfill({ json: { ok: true, settings: {}, actions: [], available: [] } }))
  await page.goto("https://stream.test/")
  await page.addStyleTag({ content: css })
  await page.addScriptTag({
    content: `globalThis.__typingDiag = { recording: false, projectionCalls: 0, projectionTimesMs: [] };\n${script}`,
  })

  const box = page.locator("form textarea").first()
  await box.waitFor()
  await page.evaluate(() => (window as any).advance())
  await page.waitForFunction(() => document.querySelector('[data-message-id="live-answer"]')?.textContent?.includes("part-1"))

  // Verify pending prompt is displayed once without duplicates when enabled
  if (withPendingPrompt) {
    const matches = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-testid="studio-chat-message-user"]')]
      return nodes.filter((el) => (el.textContent || "").includes("UNIQUE_PENDING_PROMPT_TEXT")).length
    })
    assert.equal(matches, 1, "pending prompt must render once without duplicates")
  }

  await box.focus()
  await box.evaluate((el) => {
    const input = el as HTMLTextAreaElement
    ;(window as any).__keyFrames = []
    ;(window as any).__interleave = false
    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key.length !== 1) return
      const start = performance.now()
      const expected = input.value + event.key
      if ((window as any).__interleave) (window as any).advance()
      requestAnimationFrame(() => {
        if (input.value === expected) {
          ;(window as any).__keyFrames.push(performance.now() - start)
        }
      })
    })
  })

  const startRec = () => page.evaluate(() => {
    const d = (globalThis as any).__typingDiag
    d.recording = true
    d.projectionCalls = 0
    d.projectionTimesMs = []
  })
  const stopRec = () => page.evaluate(() => {
    const d = (globalThis as any).__typingDiag
    d.recording = false
    return { projectionCalls: d.projectionCalls as number, projectionTimesMs: [...d.projectionTimesMs] as number[] }
  })

  // Phase A: 20 keystrokes with NO new agent text
  await startRec()
  await page.evaluate(() => { (window as any).__keyFrames = []; (window as any).__interleave = false })
  const keysA = "abcdefghijklmnopqrst"
  for (let i = 0; i < keysA.length; i += 1) {
    await page.keyboard.press(keysA[i])
    await page.waitForFunction((n) => (window as any).__keyFrames.length === n, i + 1)
  }
  const phaseA = await stopRec()
  assert.equal(await box.inputValue(), keysA, "all 20 typed keys must appear immediately")
  assert.equal(
    phaseA.projectionCalls,
    0,
    `20 keystrokes with no agent update (${messageCount} msgs, pendingPrompt=${withPendingPrompt}) must trigger 0 transcript projection calls (got ${phaseA.projectionCalls})`,
  )

  // Phase B: 20 agent streaming updates with NO typing
  await startRec()
  const revBeforeB = await page.evaluate(() => (window as any).revision as number)
  for (let i = 1; i <= 20; i += 1) {
    await page.evaluate(() => (window as any).advance())
    await page.waitForFunction((n) => document.querySelector('[data-message-id="live-answer"]')?.textContent?.includes("part-" + n), revBeforeB + i)
  }
  const phaseB = await stopRec()
  assert.ok(phaseB.projectionCalls >= 1 && phaseB.projectionCalls <= 20, `20 agent updates should project at most 20 times (got ${phaseB.projectionCalls})`)

  // Phase C: 20 interleaved pairs (1 keystroke + 1 agent update)
  await startRec()
  await page.evaluate(() => { (window as any).__keyFrames = []; (window as any).__interleave = true })
  const revBeforeC = await page.evaluate(() => (window as any).revision as number)
  const keysC = "0123456789abcdefghij"
  for (let i = 0; i < keysC.length; i += 1) {
    await page.keyboard.press(keysC[i])
    await page.waitForFunction((n) => document.querySelector('[data-message-id="live-answer"]')?.textContent?.includes("part-" + n), revBeforeC + i + 1)
    await page.waitForFunction((n) => (window as any).__keyFrames.length === n, i + 1)
  }
  const phaseC = await stopRec()
  assert.equal(await box.inputValue(), keysA + keysC, "interleaved typing must preserve all 40 characters")
  assert.ok(
    phaseC.projectionCalls <= 20,
    `20 interleaved pairs (${messageCount} msgs, pendingPrompt=${withPendingPrompt}) must project at most once per agent update (<= 20, got ${phaseC.projectionCalls})`,
  )

  // Preserved behaviors on the 1,000-msg pendingPrompt run: queued bubble, switch, Stop, resume
  if (messageCount === 1000 && withPendingPrompt) {
    await page.evaluate(() => {
      (window as any).setQueuedPrompts([{ id: "q-1", queueRowId: "q-1", body: "QUEUED_FOLLOW_UP_ITEM", createdAt: "2026-10-25T00:01:00.000Z" }])
    })
    await page.waitForFunction(() => document.body.innerText.includes("QUEUED_FOLLOW_UP_ITEM"))

    // Conversation switch away and back keeps per-conversation draft intact
    await page.evaluate(() => (window as any).__panel.switchTo("conv-C"))
    await page.waitForFunction(() => document.querySelector('[data-testid="conv-marker"]')?.getAttribute("data-conv") === "conv-C")
    assert.equal(await box.inputValue(), "", "switching to conv-C clears conv-B text from composer")
    await page.evaluate(() => (window as any).__panel.switchTo("conv-B"))
    await page.waitForFunction(() => document.querySelector('[data-testid="conv-marker"]')?.getAttribute("data-conv") === "conv-B")
    assert.equal(await box.inputValue(), keysA + keysC, "returning to conv-B restores typed draft")

    // Clear composer to reveal plain Stop mark, click Stop, then resume and verify live reply updates
    await box.fill("")
    const stopBtn = page.locator("button").filter({ has: page.getByTestId("composer-stop-mark") })
    await stopBtn.waitFor()
    await stopBtn.click()
    await page.waitForFunction(() => ((window as any).__stops || []).length === 1)

    await page.evaluate(() => (window as any).setRunningOverride(true))
    await page.evaluate(() => (window as any).advance())
    const nextRev = await page.evaluate(() => (window as any).revision as number)
    await page.waitForFunction((n) => document.querySelector('[data-message-id="live-answer"]')?.textContent?.includes("part-" + n), nextRev)
  }

  assert.deepEqual(errors, [], "no page errors during typing/streaming scenario")
  await context.close()
}

test("typing in the real composer while an agent responds causes 0 redundant transcript projections (50 & 1,000 msgs, with & without pendingPrompt)", async (t) => {
  const css = await motionRegressionCss()
  const projectionStub = buildInstrumentedProjectionStub()
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())

  for (const messageCount of [50, 1000]) {
    for (const withPendingPrompt of [false, true]) {
      await runScenario(browser, css, projectionStub, messageCount, withPendingPrompt)
    }
  }
})
