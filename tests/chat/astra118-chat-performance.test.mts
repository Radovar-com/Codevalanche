import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const MESSAGE_COUNT = 10_000
const EVENTS = 30
const SAMPLES = 3
const TARGET = "app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory.tsx"

// Mount the real transcript view and projection. The shell, model discovery,
// composer and provider transport are outside this isolated renderer measurement.
const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { projectCodevalancheStudioConversationReadModel } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection";
  import { isVisibleChatConversationEntry } from "@/app/studio/_components/codevalancheStudioChatPanelModel";
  import { resolveCodevalancheTranscriptWindow, splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";
  import { CodevalancheStudioTranscriptCollapsedHistory } from "@/app/studio/_components/transcript/CodevalancheStudioTranscriptCollapsedHistory";

  const stats = { renders: {}, collapsedTurnReconciliations: 0 };
  globalThis.__stats = stats;
  function walk(fiber) {
    for (let child = fiber.child; child; child = child.sibling) {
      const previous = child.alternate;
      if (child.memoizedProps && child.memoizedProps['data-collapsed-turn-id'] !== undefined) stats.collapsedTurnReconciliations++;
      if ((previous === null || (child.flags & 1) === 1) && [0, 1, 11, 15].includes(child.tag)) {
        const type = child.type;
        const name = typeof type === 'function' ? type.displayName || type.name : type?.render?.name || type?.type?.name;
        if (name) stats.renders[name] = (stats.renders[name] || 0) + 1;
      }
      if (previous === null || child.child !== previous.child) walk(child);
    }
  }
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot = (_id, root) => {
    if (globalThis.__count) walk(root.current);
  };
  const config = globalThis.__config;
  const workspace = { id: 'workspace-perf', rootDir: '/fixture', name: 'Fixture', createdAt: '2026-10-01T00:00:00Z' };
  const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
  const entries = Array.from({ length: config.messages - 1 }, (_, index) => ({
    ...none, id: 'message-' + index, kind: index % 2 ? 'agent' : 'user',
    title: index % 2 ? 'Assistant' : 'You',
    body: 'Message ' + index + ': ' + 'A preserved message with **formatting**, details and a code reference. '.repeat(6),
    createdAt: new Date(Date.UTC(2026, 9, 1) + index * 1000).toISOString(), relatedId: null, status: 'success',
  }));
  const conversation = { id: 'conversation-perf', workspaceId: workspace.id, entries };
  const emptyPresentation = { labels: new Map(), dividers: new Map() };
  const scrollRef = { current: null };
  const studioTranslator = { t:key=>key, has:()=>false, formattingLocale:'en-US' };
  const noop = () => {};
  let driver;
  function Fixture() {
    const [body, setBody] = React.useState('Live answer.');
    const [revision, setRevision] = React.useState(0);
    const [controls, setControls] = React.useState({});
    const [turns, setTurns] = React.useState(() => Array.from({length: 4}, (_, index) => ({id:'old-' + index, role:'user', title:'You', body:'Old body ' + index})));
    driver = {
      delta(index) { flushSync(() => setBody(value => value + ' delta ' + index)); },
      revise(value) { flushSync(() => setRevision(value)); },
      controls(value) { flushSync(() => setControls(value)); },
      turns(value) { flushSync(() => setTurns(value)); },
    };
    globalThis.__driver = driver;
    const actions = {
      onShowEarlier: () => { globalThis.__clicked = ['earlier', revision]; },
      onShowAll: () => { globalThis.__clicked = ['all', revision]; },
      onRetryHistory: () => { globalThis.__clicked = ['retry', revision]; },
    };
    if (config.semantics) return React.createElement(CodevalancheStudioTranscriptCollapsedHistory, {
      turns: turns.map(turn => ({...turn})), ...actions, ...controls,
    });
    const localEntries = [{ id:'live-answer', role:'assistant', title:'Assistant', body,
      createdAt:'2026-10-25T00:00:00Z', modelId:'fixture', status:'responding' }];
    const readModel = projectCodevalancheStudioConversationReadModel({ serverEntries: entries, localEntries, isServerChatTurn: isVisibleChatConversationEntry });
    const window = resolveCodevalancheTranscriptWindow({ totalTurns: readModel.turns.length, extendedBy: 0 });
    const split = splitCodevalancheTranscriptTurns(readModel.turns, window);
    const input = {
      selectedWorkspace: workspace, conversationId: conversation.id, conversation, localEntries,
      agentLoopHistory: [], desktopAgentRunHistory: [], pendingPromptAttachments: [], queuedPrompts: [],
      latestReviewCompare:null, latestReviewRunId:null, copiedChatMessageId:null,
      collapsedChangedFilesByMessageId:{}, aiReviewDecisions:{}, aiReviewComments:{},
      chatScrollRef:scrollRef, isRunningAgent:true, showInitialBrief:false,
      pendingPrompt:null, latestRun:null, desktopAgentProjection:null, activityLedger:null,
      runningElapsedMs:0, runningStatusLabel:'Working', showScrollToBottom:false,
      onCopyChatMessage:noop, onBranchChatMessage:noop, onToggleChangedFiles:noop, onUndoChangedFiles:noop,
      onReviewFileDecision:noop, onReviewHunkDecision:noop, onApplyHunkChoices:noop,
      onReviewHunkComment:noop, onReviewHunkCommentEdit:noop, onReviewHunkCommentDelete:noop,
      onScroll:noop, onWheel:noop, onScrollToBottom:noop,
    };
    return React.createElement(CodevalancheStudioChatTranscriptView, {
      input, chatTranscriptSurfaceId:'chat-perf', conversationEntries:entries,
      collapsedConversationTurns:split.collapsed.map(turn => ({id:turn.id, role:turn.role, title:turn.title, body:turn.body})),
      renderedConversationTurns:split.rendered, visibleConversationTurns:readModel.turns,
      visibleLocalEntries:localEntries, deferredTranscriptSize:split.rendered.length,
      followUpNotice:null, handleQuoteSelection:noop, hasVisibleThreadContent:true,
      isNewConversationDraft:false, latestRunAlreadyInConversation:false,
      openAttachmentPreview:noop, pendingPromptAlreadyInConversation:false,
      selectedChatModelDriverId:null, shouldRenderResponseTimeline:false,
      shouldShowActivityLedgerInThread:false, studioTranslator,
      terminalVerdictAlreadyInTranscript:false,
      transcriptOriginLabelByEntryId:emptyPresentation.labels, transcriptOriginPresentation:emptyPresentation,
      transcriptWindow:{window, showEarlier:noop, showAll:noop},
    });
  }
  globalThis.__root = createRoot(document.getElementById('root'));
  flushSync(() => globalThis.__root.render(React.createElement(Fixture)));
`

const PRELUDE = `globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber:true, renderers:new Map(), inject(){return 1;}, checkDCE(){},
  onCommitFiberUnmount(){}, onPostCommitFiberRoot(){}, onCommitFiberRoot(){}, onScheduleFiberRoot(){}, setStrictMode(){}
};`

async function bundle(): Promise<string> {
  const source = PRELUDE + await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in the performance fixture')}};",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
      const fullTranslator = { locale:'en', formattingLocale:'en-US', pseudo:false, t:translate, has:key=>COPY[key]!==undefined };
      exports.useCodevalancheStudioLocalization = () => ({ translator:fullTranslator, t:translate });` },
  })
  return source
}

async function mount(page: Page, source: string, semantics = false): Promise<void> {
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  // Keep the collapsed-history sentinel outside the viewport. This fixture
  // measures streaming; the reader has not requested an older window.
  await page.addStyleTag({ content: '#root { padding-top: 2000px }' })
  await page.evaluate(config => { (globalThis as any).__config = config }, { messages: MESSAGE_COUNT, semantics })
  await page.addScriptTag({ content: source })
  try {
    await page.waitForSelector('[data-testid="studio-transcript-collapsed-history"]', { state: "attached", timeout: 5000 })
  } catch (error) {
    throw new Error(`transcript failed to mount: ${errors.join(" | ")}`, { cause: error })
  }
  if (!semantics) await page.waitForSelector('[data-message-id="live-answer"]', { state: "attached" })
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.deepEqual(errors, [], "the real transcript mounts without runtime errors")
}

type Sample = { events: number; renders: Record<string, number>; collapsedTurnReconciliations: number; elapsedMs: number; retainedHeapBytes: number; domElements: number }

async function measure(page: Page): Promise<Sample> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("HeapProfiler.collectGarbage")
  const result = await page.evaluate(async count => {
    const g = globalThis as any
    g.__stats.renders = {}
    g.__stats.collapsedTurnReconciliations = 0
    g.__count = true
    const started = performance.now()
    for (let index = 0; index < count; index++) {
      g.__driver.delta(index)
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    g.__count = false
    return { events: count, ...g.__stats, elapsedMs: performance.now() - started, domElements: document.querySelectorAll('*').length }
  }, EVENTS)
  await cdp.send("HeapProfiler.collectGarbage")
  const heap = await cdp.send("Runtime.getHeapUsage")
  await cdp.detach()
  return { ...result, retainedHeapBytes: heap.usedSize }
}

test("ASTRA-118: a stream event leaves the 9,960 collapsed messages unreconciled", async t => {
  const source = await bundle()
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const samples: Sample[] = []
  for (let sample = 0; sample < SAMPLES; sample++) {
    const page = await browser.newPage()
    await mount(page, source)
    assert.equal(await page.locator('[data-collapsed-turn-id]').count(), MESSAGE_COUNT - 40)
    assert.equal(await page.locator('[data-testid="studio-chat-message-user"], [data-testid="studio-chat-message-assistant"]').count(), 40)
    samples.push(await measure(page))
    assert.match(await page.locator('[data-message-id="live-answer"]').innerText(), /delta 29/)
    await page.close()
  }
  const result = { messages: MESSAGE_COUNT, samples, chromium: browser.version(), node: process.version,
    componentSourceSha256: createHash("sha256").update(await readFile(TARGET)).digest("hex") }
  t.diagnostic(JSON.stringify(result))
  const phase = process.env.ASTRA118_PERF_PHASE
  if (phase === "before" || phase === "after") {
    const directory = path.resolve("audit/ASTRA-118")
    await mkdir(directory, { recursive: true })
    const file = path.join(directory, "performance.json")
    let previous: Record<string, unknown> = {}
    try { previous = JSON.parse(await readFile(file, "utf8")) } catch {}
    const report: Record<string, any> = { ...previous, schemaVersion: 1,
      scope: "Real transcript view and conversation projection; simplified 40-message tail; shell, composer, lazy live timeline and provider transport excluded.",
      methods: { renders: "React committed function work via DevTools hook; collapsedTurnReconciliations counts visited collapsed host fibers below changed child pointers", memory: "Chromium Runtime.getHeapUsage usedSize after HeapProfiler.collectGarbage; fresh page per sample", elapsed: "30 synchronous stream updates with a zero-delay yield after each; includes the yield" },
      [phase]: result }
    if (report.before && report.after) {
      const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!
      const values = (phase: string, read: (sample: Sample) => number) => median(report[phase].samples.map(read))
      const heapBefore = values("before", sample => sample.retainedHeapBytes)
      const heapAfter = values("after", sample => sample.retainedHeapBytes)
      report.comparison = {
        medianRetainedHeapBytes: { before: heapBefore, after: heapAfter, reductionPercent: (1 - heapAfter / heapBefore) * 100 },
        medianElapsedMsFor30Events: { before: values("before", sample => sample.elapsedMs), after: values("after", sample => sample.elapsedMs) },
        collapsedTurnReconciliationsPerEvent: { before: values("before", sample => sample.collapsedTurnReconciliations / sample.events), after: values("after", sample => sample.collapsedTurnReconciliations / sample.events) },
        liveChatMessageRendersPerEvent: { before: values("before", sample => (sample.renders.ChatMessage ?? 0) / sample.events), after: values("after", sample => (sample.renders.ChatMessage ?? 0) / sample.events) },
        limitation: "This isolates collapsed-history work. It does not establish a 3x reduction in whole-chat component renders or elapsed time; elapsed samples include scheduler yields and cold JIT variation.",
      }
    }
    await writeFile(file, JSON.stringify(report, null, 2) + "\n")
  }
  for (const sample of samples) {
    assert.equal(sample.collapsedTurnReconciliations, 0, "unchanged collapsed messages must bypass React reconciliation on every stream event")
    assert.ok((sample.renders.ChatMessage ?? 0) <= EVENTS, "only the live message renders for a stream event")
  }
})

test("ASTRA-118: hidden history still updates text, metadata, controls and their latest callbacks", async t => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await mount(page, await bundle(), true)
  const region = page.getByTestId("studio-transcript-collapsed-text")
  assert.equal(await region.getAttribute("aria-hidden"), null)
  assert.equal(await region.getAttribute("role"), "region")
  assert.match(await region.textContent() ?? "", /Old body 0/)
  await page.evaluate(() => {
    const g = globalThis as any
    g.__driver.turns([{ id: "edited", role: "assistant", title: "Changed title", body: "Changed body" }])
    g.__driver.revise(7)
  })
  assert.equal(await region.textContent(), "Changed title\nChanged body\n")
  assert.equal(await region.locator('[data-collapsed-turn-id="edited"]').getAttribute("data-collapsed-turn-role"), "assistant")
  for (const turn of [
    { id: "edited", role: "assistant", title: "Changed title", body: "Body revision" },
    { id: "edited", role: "assistant", title: "Title revision", body: "Body revision" },
    { id: "edited", role: "user", title: "Title revision", body: "Body revision" },
    { id: "new-id", role: "user", title: "Title revision", body: "Body revision" },
  ]) {
    await page.evaluate(value => (globalThis as any).__driver.turns([value]), turn)
    assert.equal(await region.textContent(), `${turn.title}\n${turn.body}\n`)
    assert.equal(await region.locator(`[data-collapsed-turn-id="${turn.id}"]`).getAttribute("data-collapsed-turn-role"), turn.role)
  }
  await page.getByTestId("studio-transcript-show-earlier").click()
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__clicked), ["earlier", 7])
  await page.getByTestId("studio-transcript-show-all").click()
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__clicked), ["all", 7])
  await page.evaluate(() => (globalThis as any).__driver.controls({ historyOlderRemaining: 2, historyLoading: true }))
  assert.equal(await page.getByTestId("studio-transcript-history-loading").getAttribute("data-loading"), "true")
  await page.evaluate(() => (globalThis as any).__driver.controls({ historyOlderRemaining: 2, historyIncomplete: true }))
  await page.getByTestId("studio-transcript-history-retry").click()
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__clicked), ["retry", 7])
  await page.evaluate(() => (globalThis as any).__driver.turns([]))
  assert.equal(await page.getByTestId("studio-transcript-collapsed-text").count(), 0)
  await page.close()
})
