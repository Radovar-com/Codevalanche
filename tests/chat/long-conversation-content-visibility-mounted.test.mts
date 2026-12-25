// Ș5 FINAL-4: a finished message skips layout and paint while it is off screen
// (`content-visibility: auto`), so a word the agent writes into a long open
// history no longer re-lays out every earlier message. That must change nothing
// a reader can see. This mounts the real transcript with the real stylesheet,
// a long conversation with wide code blocks, lists and links, and compares the
// screenshot of every reading position against the same page with the
// property switched off: the bottom, each jump to a message, wheel steps upward,
// a hovered old message with its action row, and the keyboard focus ring on
// that row. Shadows and rings past a message's edge are what paint containment
// would cut; the first comparison caught exactly that.
import assert from "node:assert/strict"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

const MESSAGES = 161
const TICK = String.fromCharCode(96)

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { projectCodevalancheStudioConversationReadModel } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection";
  import { isVisibleChatConversationEntry } from "@/app/studio/_components/codevalancheStudioChatPanelModel";
  import { resolveCodevalancheTranscriptWindow, splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";

  const T = ${JSON.stringify(TICK)};
  const NL = String.fromCharCode(10);
  const workspace = { id: 'workspace-cv', rootDir: '/fixture', name: 'Fixture', createdAt: '2026-10-01T00:00:00Z' };
  const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
  const answer = index => [
    'Answer ' + index + '. A paragraph with **bold**, a [link](https://example.com) and ' + T + 'inline code' + T + ' that wraps over two lines in the column. '.repeat(1 + index % 3),
    '', '- first point', '- second point with ' + T + 'code' + T, '- third point', '',
    T + T + T + 'ts',
    ...Array.from({ length: 3 + index % 7 }, (_, line) => 'const value' + line + ' = store.read("run-' + index + '").projection.logicView().messages.filter(message => message.kind === "agent" && message.status !== "cancelled").map(message => message.body).join(", ") // wide line ' + line),
    T + T + T, '',
    index % 4 === 1 ? '| Step | Result |' + NL + '| --- | --- |' + NL + '| read | ok |' + NL + '| write | ok |' : 'Closing paragraph. '.repeat(1 + index % 5),
  ].join(NL);
  const entries = Array.from({ length: ${MESSAGES} - 1 }, (_, index) => ({
    ...none, id: 'message-' + index, kind: index % 2 ? 'agent' : 'user',
    title: index % 2 ? 'Assistant' : 'You',
    body: index % 2 ? answer(index) : 'Question ' + index + ': why is readHistory slow at startup? '.repeat(1 + index % 4),
    createdAt: new Date(Date.UTC(2026, 9, 1) + index * 1000).toISOString(), relatedId: null, status: 'success',
  }));
  const conversation = { id: 'conversation-cv', workspaceId: workspace.id, entries };
  const emptyPresentation = { labels: new Map(), dividers: new Map() };
  const scrollRef = { current: null };
  const studioTranslator = { t:key=>key, has:()=>false, formattingLocale:'en-US' };
  const noop = () => {};
  function Fixture() {
    const localEntries = [{ id:'live-answer', role:'assistant', title:'Assistant', body:'Live answer that is still being written.',
      createdAt:'2026-10-25T00:00:00Z', modelId:'fixture', status:'responding' }];
    const readModel = projectCodevalancheStudioConversationReadModel({ serverEntries: entries, localEntries, isServerChatTurn: isVisibleChatConversationEntry });
    const window = resolveCodevalancheTranscriptWindow({ totalTurns: readModel.turns.length, extendedBy: 100000 });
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
      input, chatTranscriptSurfaceId:'chat-cv', conversationEntries:entries,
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

async function bundle(): Promise<string> {
  return await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in this fixture')}};",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
      const fullTranslator = { locale:'en', formattingLocale:'en-US', pseudo:false, t:translate, has:key=>COPY[key]!==undefined };
      exports.useCodevalancheStudioLocalization = () => ({ translator:fullTranslator, t:translate });` },
  })
}

const SWITCHED_OFF = "[data-message-id]{content-visibility:visible!important;contain-intrinsic-size:none!important}"
const NO_MOTION = "*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}"

async function mount(page: Page, source: string, css: string, off: boolean): Promise<void> {
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<!doctype html><html><body><div id="root" style="height:100vh"></div></body></html>')
  await page.addStyleTag({ content: css })
  await page.addStyleTag({ content: NO_MOTION + (off ? SWITCHED_OFF : "") })
  await page.addScriptTag({ content: source })
  await page.waitForSelector('[data-message-id="live-answer"]', { state: "attached", timeout: 10000 })
  await page.evaluate(() => document.fonts.ready)
  await settle(page)
  assert.deepEqual(errors, [], "the real transcript mounts without runtime errors")
}

const settle = (page: Page) => page.evaluate(() => new Promise<void>(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50)))))

// The transcript's own scroller: the element that actually scrolls.
const SCROLLER = `(() => [...document.querySelectorAll('*')].find(el => {
  const style = getComputedStyle(el); return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 10 }))()`

// The conversation follows its end the way the app's scroll controller does:
// pinned to the bottom again whenever the content below grows.
async function followEnd(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const moved = await page.evaluate(`(() => { const el = ${SCROLLER}; const before = el.scrollTop; el.scrollTop = el.scrollHeight; return el.scrollTop !== before })()`)
    await settle(page)
    if (!moved && attempt > 0) return
  }
}

type Shot = { name: string; png: Buffer }

async function readingPositions(page: Page): Promise<Shot[]> {
  const shots: Shot[] = []
  const shot = async (name: string) => { await settle(page); shots.push({ name, png: await page.screenshot() }) }
  await followEnd(page)
  await shot("bottom")
  // Wheel steps upward from the bottom, as a reader scrolls back.
  await page.mouse.move(640, 430)
  // A mouse wheel notch is 100 px on Windows; a reader flicks a few at a time.
  for (let step = 1; step <= 6; step++) {
    for (let notch = 0; notch < 17; notch++) { await page.mouse.wheel(0, -100); await settle(page) }
    await shot(`wheel-up-${step}`)
  }
  // Jumps to a message (search, a link to an earlier answer): far away messages
  // that were never on screen before.
  for (const index of [1, 41, 81, 121, 157]) {
    await page.evaluate(id => document.querySelector(`[data-message-id="${id}"]`)!.scrollIntoView({ block: "start" }), `message-${index}`)
    await shot(`jump-message-${index}`)
  }
  // An old answer hovered: its action row appears.
  await page.evaluate(() => document.querySelector('[data-message-id="message-41"]')!.scrollIntoView({ block: "center" }))
  await settle(page)
  const box = await page.locator('[data-message-id="message-41"]').boundingBox()
  assert.ok(box, "the old answer is on screen")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 8)
  await shot("hover-old-answer")
  // Keyboard focus on that row's first button: its focus ring sits at the
  // bottom edge of the message, where content-visibility would cut it.
  await page.locator('[data-message-id="message-41"] [data-testid="studio-chat-message-actions"] button').first().focus()
  await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab")
  await shot("focus-old-answer-copy")
  // Every message has been on screen once now; back to the bottom.
  await followEnd(page)
  await shot("bottom-again")
  return shots
}

// The longest straight run of changed pixels. Turning the property off moves a
// rounded corner's antialiasing by a level or two on a handful of pixels, which
// no eye sees; a shadow or focus ring cut at a message's edge is a line along
// that edge, 11 px and longer in this fixture (measured before the clip margin).
// Keep canvas decoding and comparison together so only the result crosses CDP.
async function longestChangedRun(page: Page, left: Buffer, right: Buffer): Promise<number> {
  return page.evaluate(async ({ left, right }) => {
    async function decode(base64: string) {
      const response = await fetch("data:image/png;base64," + base64)
      const bitmap = await createImageBitmap(await response.blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext("2d")!
      context.drawImage(bitmap, 0, 0)
      return { width: bitmap.width, height: bitmap.height, data: context.getImageData(0, 0, bitmap.width, bitmap.height).data }
    }

    const a = await decode(left), b = await decode(right)
    if (a.width !== b.width || a.height !== b.height) return Number.POSITIVE_INFINITY
    const changed = new Set<number>()
    for (let offset = 0; offset < a.data.length; offset += 4) {
      if (a.data[offset] !== b.data[offset] || a.data[offset + 1] !== b.data[offset + 1] || a.data[offset + 2] !== b.data[offset + 2]) changed.add(offset / 4)
    }
    const seen = new Set<number>()
    let longest = 0
    for (const start of changed) {
      if (seen.has(start)) continue
      seen.add(start)
      const stack = [start], xs = new Set<number>(), ys = new Set<number>()
      while (stack.length) {
        const index = stack.pop()!, x = index % a.width, y = Math.floor(index / a.width)
        xs.add(x); ys.add(y)
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy, next = ny * a.width + nx
          if (nx >= 0 && ny >= 0 && nx < a.width && ny < a.height && changed.has(next) && !seen.has(next)) { seen.add(next); stack.push(next) }
        }
      }
      longest = Math.max(longest, xs.size, ys.size)
    }
    return longest
  }, { left: left.toString("base64"), right: right.toString("base64") })
}

// WebKitGTK, the Linux window, has no overflow-clip-margin. Renaming the property
// in the stylesheet gives Chromium the same gap: rule and @supports both miss.
test("without a clip margin the hovered message still shows its actions", async t => {
  const [source, css] = await Promise.all([bundle(), motionRegressionCss()])
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  await mount(page, source, css.replaceAll("overflow-clip-margin", "overflow-no-such-margin"), false)
  await page.evaluate(() => document.querySelector('[data-message-id="message-41"]')!.scrollIntoView({ block: "center" }))
  await settle(page)
  const box = await page.locator('[data-message-id="message-41"]').boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 8)
  await settle(page)
  const reached = await page.evaluate(() => {
    const button = document.querySelector('[data-message-id="message-41"] [data-testid="studio-chat-message-actions"] button')!
    const at = button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2))
  })
  assert.equal(reached, true, "the action bar under the message is on screen and takes the pointer")
})

test("a long conversation looks the same with off-screen messages skipped", async t => {
  const [source, css] = await Promise.all([bundle(), motionRegressionCss()])
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu", "--font-render-hinting=none"] })
  t.after(() => browser.close())
  const capture = async (off: boolean) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
    await mount(page, source, css, off)
    const facts = await page.evaluate(() => {
      const finished = document.querySelector('[data-message-id="message-41"]')!
      const live = document.querySelector('[data-message-id="live-answer"]')!
      return { clip: getComputedStyle(finished).overflowClipMargin, finished: getComputedStyle(finished).contentVisibility, live: getComputedStyle(live).contentVisibility,
        messages: document.querySelectorAll("[data-message-id]").length, wideCode: document.querySelectorAll("code").length }
    })
    const shots = await readingPositions(page)
    await page.close()
    return { facts, shots }
  }
  const on = await capture(false)
  const off = await capture(true)
  assert.equal(on.facts.finished, "auto", "a finished message skips work while it is off screen")
  assert.equal(on.facts.live, "visible", "the message being written is laid out in full, so following the end stays exact")
  assert.equal(off.facts.finished, "visible")
  assert.ok(on.facts.messages >= MESSAGES, `the whole history is drawn (${on.facts.messages})`)
  assert.ok(on.facts.wideCode >= 200, `the answers carry wide code blocks (${on.facts.wideCode})`)
  assert.equal(on.facts.clip, "28px", "shadows, focus rings and the hover toolbar in the gap past a message's edge are kept (§5b.2)")
  const decoder = await browser.newPage()
  const differences: { name: string; run: number }[] = []
  for (const [index, shot] of on.shots.entries())
    differences.push({ name: shot.name, run: await longestChangedRun(decoder, shot.png, off.shots[index]!.png) })
  t.diagnostic(JSON.stringify(differences)); t.diagnostic(JSON.stringify(on.facts))
  assert.deepEqual(differences.filter(entry => entry.run > 8), [], "no reading position shows a visible difference")
})
