import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import * as markerResolution from "../../app/studio/_components/transcript/markerResolution.ts"
import * as scrollRestore from "../../app/studio/_components/transcript/scrollRestore.ts"
import * as readingPositionsDurable from "../../app/studio/_components/transcript/readingPositionsDurable.ts"
import * as revealRequest from "../../app/studio/_components/transcript/revealRequest.ts"
import * as olderHistoryTrigger from "../../app/studio/_components/transcript/olderHistoryTrigger.ts"
import * as timelineAnchoring from "../../app/studio/_components/containers/agentChatTimelineAnchoring.ts"

import {
  buildAgentChatSubmittedAssistantMessageIds,
  buildAgentChatSubmittedUserMessageIds,
  buildAgentChatTimelineAnchorMetrics,
  buildAgentChatTimelineAnchorSpacerHeight,
  decideAgentChatTimelineScroll,
} from "../../app/studio/_components/containers/agentChatTimelineAnchoring.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const SCROLL_CONTROLLER_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/containers/useAgentChatScrollController.ts",
)
const CHAT_PANEL_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/CodevalancheStudioChatPanel.tsx",
)

test("submitted-turn identity follows the pending-to-local handoff without DOM order assumptions", () => {
  assert.deepEqual(buildAgentChatSubmittedUserMessageIds("draft-42"), [
    "agent-loop-user-draft-42",
    "desktop-user-draft-42",
  ])
  assert.deepEqual(buildAgentChatSubmittedUserMessageIds("  "), [])
  assert.deepEqual(buildAgentChatSubmittedUserMessageIds(null), [])
  assert.deepEqual(buildAgentChatSubmittedAssistantMessageIds("draft-42"), [
    "agent-loop-assistant-draft-42",
    "desktop-assistant-draft-42",
  ])
  assert.deepEqual(buildAgentChatSubmittedAssistantMessageIds(null), [])
})

test("timeline anchoring derives a bounded target from transcript geometry", () => {
  assert.deepEqual(
    buildAgentChatTimelineAnchorMetrics({
      anchorContentTop: 300,
      clientHeight: 600,
      scrollHeight: 760,
      topInset: 24,
    }),
    {
      targetScrollTop: 276,
      turnHeight: 460,
      usableViewportHeight: 576,
      overflowsUsableViewport: false,
    },
  )

  assert.deepEqual(
    buildAgentChatTimelineAnchorMetrics({
      anchorContentTop: 300,
      clientHeight: 500,
      scrollHeight: 900,
      topInset: 20,
    }),
    {
      targetScrollTop: 280,
      turnHeight: 600,
      usableViewportHeight: 480,
      overflowsUsableViewport: true,
    },
  )
})

test("timeline anchoring measures only the active turn when later transcript content exists", () => {
  assert.deepEqual(
    buildAgentChatTimelineAnchorMetrics({
      anchorContentTop: 300,
      turnContentBottom: 760,
      clientHeight: 600,
      scrollHeight: 4_000,
      topInset: 24,
    }),
    {
      targetScrollTop: 276,
      turnHeight: 460,
      usableViewportHeight: 576,
      overflowsUsableViewport: false,
    },
  )
})

test("timeline anchoring rejects invalid geometry instead of emitting unsafe scroll targets", () => {
  assert.equal(buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: Number.NaN,
    clientHeight: 500,
    scrollHeight: 900,
    topInset: 20,
  }), null)
  assert.equal(buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 300,
    clientHeight: -1,
    scrollHeight: 900,
    topInset: 20,
  }), null)
  assert.equal(buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 901,
    clientHeight: 500,
    scrollHeight: 900,
    topInset: 20,
  }), null)
})

test("a new user turn follows the end like an ordinary chat, measured or not", () => {
  const metrics = buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 300,
    clientHeight: 600,
    scrollHeight: 760,
    topInset: 24,
  })
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "following-end",
    event: "new-user-turn",
    distanceFromBottom: 200,
    anchorMetrics: metrics,
  }), {
    mode: "following-end",
    action: "scroll-end",
    showScrollToBottom: false,
  })

  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "free-scrolling",
    event: "new-user-turn",
    distanceFromBottom: 200,
    anchorMetrics: null,
  }), {
    mode: "following-end",
    action: "scroll-end",
    showScrollToBottom: false,
  })
})

test("streaming growth keeps following the submitted turn until the reader deliberately detaches", () => {
  const overflowing = buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 300,
    clientHeight: 500,
    scrollHeight: 900,
    topInset: 20,
  })
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "anchoring-new-turn",
    event: "content",
    distanceFromBottom: 220,
    anchorMetrics: overflowing,
  }), {
    mode: "following-end",
    action: "scroll-end",
    showScrollToBottom: false,
  })

  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "free-scrolling",
    event: "content",
    distanceFromBottom: 300,
    anchorMetrics: null,
  }), {
    mode: "free-scrolling",
    action: "hold",
    showScrollToBottom: true,
  })
})

test("reader intent and explicit navigation produce closed state transitions", () => {
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "anchoring-new-turn",
    event: "reader-scroll",
    distanceFromBottom: 300,
    anchorMetrics: null,
    anchorAligned: false,
  }), {
    mode: "free-scrolling",
    action: "hold",
    showScrollToBottom: true,
  })
  // Scrolling back within the follow distance resumes following the end.
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "free-scrolling",
    event: "reader-scroll",
    distanceFromBottom: 80,
    anchorMetrics: null,
  }), {
    mode: "following-end",
    action: "hold",
    showScrollToBottom: false,
  })
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "following-end",
    event: "reader-scroll",
    distanceFromBottom: 400,
    anchorMetrics: null,
  }), {
    mode: "free-scrolling",
    action: "hold",
    showScrollToBottom: true,
  })
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "free-scrolling",
    event: "content",
    distanceFromBottom: 100,
    anchorMetrics: null,
  }), {
    mode: "free-scrolling",
    action: "hold",
    showScrollToBottom: true,
  })
  assert.deepEqual(decideAgentChatTimelineScroll({
    mode: "free-scrolling",
    event: "jump-to-end",
    distanceFromBottom: 400,
    anchorMetrics: null,
  }), {
    mode: "following-end",
    action: "scroll-end",
    showScrollToBottom: false,
  })
})

test("conversation change never transfers anchoring state between conversations", () => {
  const carriedMetrics = buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 300,
    turnContentBottom: 500,
    clientHeight: 600,
    scrollHeight: 900,
  })
  assert.ok(carriedMetrics)
  for (const mode of ["following-end", "anchoring-new-turn", "free-scrolling"] as const) {
    assert.deepEqual(
      decideAgentChatTimelineScroll({
        mode,
        event: "conversation-change",
        distanceFromBottom: 480,
        anchorMetrics: carriedMetrics,
      }),
      {
        mode: "following-end",
        action: "scroll-end",
        showScrollToBottom: false,
      },
      `stale ${mode} state must not leak into the next conversation`,
    )
  }
})

test("a short anchored turn reserves exactly the missing headroom below the transcript", () => {
  // Reproduces the measured live clamp: target 3436 was above maxScrollTop 3225,
  // so the anchor sat 271px down. The spacer restores exact reachability.
  const clampedMetrics = buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 3456,
    turnContentBottom: 3672,
    clientHeight: 463,
    scrollHeight: 3688,
  })
  assert.ok(clampedMetrics)
  assert.equal(clampedMetrics.turnHeight, 216)
  assert.equal(clampedMetrics.usableViewportHeight, 443)
  assert.equal(buildAgentChatTimelineAnchorSpacerHeight(clampedMetrics), 227)

  const overflowingMetrics = buildAgentChatTimelineAnchorMetrics({
    anchorContentTop: 100,
    turnContentBottom: 900,
    clientHeight: 400,
    scrollHeight: 1000,
  })
  assert.ok(overflowingMetrics)
  assert.equal(
    buildAgentChatTimelineAnchorSpacerHeight(overflowingMetrics),
    0,
    "a turn taller than the usable viewport needs no reserved headroom",
  )
  assert.equal(buildAgentChatTimelineAnchorSpacerHeight(null), 0)
})

test("the side-effect owner reserves headroom only for a live anchored turn", async () => {
  const hookSource = await fs.readFile(SCROLL_CONTROLLER_PATH, "utf8")
  const panelSource = readCodevalancheStudioChatPanelSource()
  assert.match(hookSource, /anchorSpacerRef/)
  assert.match(
    hookSource,
    /decision\.mode === "anchoring-new-turn" && input\.isRunningAgent[\s\S]{0,120}buildAgentChatTimelineAnchorSpacerHeight/,
    "headroom exists only while the anchored response is still streaming",
  )
  const applyStart = hookSource.indexOf("function applyDecision")
  const applyEnd = hookSource.indexOf("function scrollChatToBottom")
  const applySource = hookSource.slice(applyStart, applyEnd)
  assert.ok(
    applySource.indexOf("setAnchorSpacerHeight") <
      applySource.indexOf('node.scrollTo({ top: metrics.targetScrollTop'),
    "the spacer must exist in the DOM before the anchor scroll is issued",
  )
  assert.match(
    hookSource,
    /function scrollChatToBottom[\s\S]{0,600}setAnchorSpacerHeight\(0\)[\s\S]{0,240}node\.scrollTo/,
    "jump to latest releases the reserved headroom before scrolling",
  )
  assert.match(
    panelSource,
    /max-w-\[680px\][\s\S]+data-testid="chat-anchor-spacer"[\s\S]{0,220}aria-hidden="true"/,
    "the spacer renders inside the scroll container after the transcript column",
  )
  assert.match(panelSource, /ref=\{input\.anchorSpacerRef\}/)
})

test("the scroll owner is instant-only, so reduced motion is respected by construction", async () => {
  const hookSource = await fs.readFile(SCROLL_CONTROLLER_PATH, "utf8")
  const panelSource = readCodevalancheStudioChatPanelSource()
  assert.doesNotMatch(hookSource, /behavior:\s*"smooth"/)
  const scrollToCalls = [...hookSource.matchAll(/scrollTo\(\{[\s\S]{0,120}?\}\)/g)]
  assert.ok(scrollToCalls.length >= 2, "the hook owns the programmatic scroll calls")
  for (const call of scrollToCalls) {
    assert.match(call[0], /behavior:\s*"auto"/, `programmatic scroll must stay instant: ${call[0]}`)
  }
  assert.doesNotMatch(
    panelSource,
    /scroll-smooth/,
    "the transcript container must not opt into CSS smooth scrolling",
  )
})

test("the side-effect owner resets anchor identity on workspace or conversation change and hydrates deterministically", async () => {
  const hookSource = await fs.readFile(SCROLL_CONTROLLER_PATH, "utf8")
  assert.match(
    hookSource,
    /event: "conversation-change"[\s\S]{0,220}\[input\.workspaceId, input\.conversationId\]/,
    "the mount/change effect issues exactly the conversation-change decision",
  )
  assert.match(
    hookSource,
    // Lot 3b: the reader's saved position in the NEW thread is applied between
    // the reset and the default decision (`applyScrollRestore`), so the three
    // resets and the effect's identity deps are pinned, not their adjacency.
    /awaitingNewTurnRef\.current = false\s*\n\s*activeSubmittedPromptIdRef\.current = null\s*\n\s*anchorElementRef\.current = null[\s\S]{0,900}?\n\s*\}, \[input\.workspaceId, input\.conversationId\]\)/,
    "anchor refs are cleared whenever the conversation identity changes",
  )
  assert.match(
    hookSource,
    /useRef<AgentChatTimelineScrollMode>\("following-end"\)/,
    "hydration starts from the deterministic following-end mode",
  )
})

test("jump to latest stays a keyboard-operable button wired to the scroll owner", async () => {
  const view = await fs.readFile("app/studio/_components/CodevalancheStudioChatTranscriptView.tsx", "utf8")
  assert.match(view, /const label = studioT\(newBelow \? "studio\.core\.seeWhatsNew" : "studio\.core\.scrollToLatestMessage"\)/,
    "the jump affordance names itself in both states")
  assert.match(view, /<Button[^>]*?type="button"\s+onClick=\{onReturn\}\s+aria-label=\{label\}\s+data-testid="studio-chat-scroll-to-latest"/,
    "the jump affordance is a real button with an accessible name")
  assert.match(view, /<ReturnToLatest [^>]*onReturn=\{\(\) => input\.onScrollToBottom\("smooth"\)\}/,
    "the jump affordance is wired to the scroll owner")
})

test("mounted scroll owner follows child-only growth, respects reader detachment and switches threads", async () => {
  const source = await fs.readFile(SCROLL_CONTROLLER_PATH, "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const refs: Array<{ current: unknown }> = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  const pending: Array<() => void> = []
  const pendingLayout: Array<() => void> = []
  let hookIndex = 0
  const react = {
    useRef(initial: unknown) {
      const index = hookIndex++
      return refs[index] ??= { current: initial }
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      react.useEffect(effect, deps, true)
    },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[] | undefined, layout = false) {
      const index = hookIndex++
      const previous = effects[index]
      if (deps && previous?.deps && deps.length === previous.deps.length
        && deps.every((value, position) => Object.is(value, previous.deps?.[position]))) return
      const queue = layout ? pendingLayout : pending
      queue.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, cleanup: effect() || undefined }
      })
    },
  }
  const dependencies: Record<string, unknown> = {
    react,
    "@/app/studio/_components/transcript/markerResolution.ts": markerResolution,
    "@/app/studio/_components/transcript/scrollRestore.ts": scrollRestore,
    "@/app/studio/_components/transcript/readingPositionsDurable.ts": readingPositionsDurable,
    "@/app/studio/_components/transcript/revealRequest.ts": revealRequest,
    // History on demand (9 Oct 2026): when a reader's climb asks for older history.
    "@/app/studio/_components/transcript/olderHistoryTrigger.ts": olderHistoryTrigger,
    "./agentChatTimelineAnchoring": timelineAnchoring,
  }
  const module = { exports: {} as Record<string, (input: Record<string, unknown>) => Record<string, unknown>> }
  new Function("require", "module", "exports", compiled)(
    (name: string) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`)
      return dependencies[name]
    }, module, module.exports,
  )

  const frames = new Map<number, () => void>()
  let nextFrame = 0
  const observers: Array<{ targets: unknown[]; notify: (target?: unknown) => void; disconnected: boolean }> = []
  const originalWindow = globalThis.window
  const originalResizeObserver = globalThis.ResizeObserver
  globalThis.window = {
    requestAnimationFrame(callback: () => void) { const id = ++nextFrame; frames.set(id, callback); return id },
    cancelAnimationFrame(id: number) { frames.delete(id) },
  } as unknown as Window & typeof globalThis
  globalThis.ResizeObserver = class {
    private observer = { targets: [] as unknown[], notify: (_target?: unknown) => {}, disconnected: false }
    constructor(callback: ResizeObserverCallback) {
      this.observer.notify = (target = content) => {
        if (this.observer.targets.includes(target)) callback([], this as unknown as ResizeObserver)
      }
      observers.push(this.observer)
    }
    observe(target: Element) { this.observer.targets.push(target) }
    disconnect() { this.observer.disconnected = true }
  } as unknown as typeof ResizeObserver
  const flushFrame = () => {
    const callbacks = [...frames.values()]
    frames.clear()
    callbacks.forEach((callback) => callback())
  }
  let shownConversationId = "thread-a"
  const content = { getAttribute: (_name: string) => shownConversationId }
  const node = {
    scrollHeight: 800, clientHeight: 400, scrollTop: 0, dataset: {} as Record<string, string>,
    firstElementChild: content,
    querySelector(selector: string) {
      return selector === '[data-testid="codevalanche-deferred-chat-transcript"]' ? content : null
    },
    querySelectorAll() { return [] },
    getBoundingClientRect() { return { top: 0 } },
    scrollTo({ top }: { top: number }) {
      this.scrollTop = Math.min(top, Math.max(0, this.scrollHeight - this.clientHeight))
    },
  }
  // Lot fidelity F-C (render churn): every `chat/setShowScrollToBottom` the
  // owner states, applied as the container's reducer applies it.
  const shownStatements: boolean[] = []
  const input = {
    workspaceId: "workspace", conversationId: "thread-a", conversationEntryCount: 1,
    latestRunId: null, pendingPromptId: null, pendingPromptCreatedAt: null,
    streamingContentLength: 100, noticeCount: 0, isRunningAgent: false,
    showScrollToBottom: false,
    dispatch: (action: { type: string; show?: boolean }) => {
      if (action.type !== "chat/setShowScrollToBottom") return
      shownStatements.push(Boolean(action.show))
      input.showScrollToBottom = Boolean(action.show)
    },
  }
  const render = () => {
    hookIndex = 0
    const controller = module.exports.useAgentChatScrollController(input)
    ;(controller.chatScrollRef as { current: unknown }).current = node
    pendingLayout.splice(0).forEach((effect) => effect())
    pending.splice(0).forEach((effect) => effect())
    return controller
  }
  try {
    let controller = render()
    flushFrame()
    assert.equal(node.scrollTop, 400)
    assert.ok(observers[0].targets.includes(content), "observe the content column, whose size changes with child rows")
    node.scrollHeight = 1000 // Timeline rows grew; no hook input changed.
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify())
    flushFrame()
    assert.equal(node.scrollTop, 600, "a followed transcript stays at the bottom after child growth")

    flushFrame()
    node.clientHeight = 280 // Composer grows; inner transcript size does not change.
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify(node))
    flushFrame()
    assert.equal(node.scrollTop, 720, "a smaller viewport remains at the followed transcript end")

    flushFrame()
    const observerCount = observers.length
    input.streamingContentLength += 1
    controller = render()
    assert.equal(observers.length, observerCount, "streaming text renders do not reattach the layout observer")
    flushFrame()

    node.scrollHeight = 1100
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify())
    node.scrollTop = 200
    ;(controller.handleChatScroll as () => void)()
    flushFrame()
    assert.equal(node.scrollTop, 200, "a queued layout frame cannot override a later reader scroll")
    node.scrollHeight = 1200
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify())
    flushFrame()
    assert.equal(node.scrollTop, 200, "child growth does not pull a reader away from earlier messages")
    node.clientHeight = 220
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify(node))
    flushFrame()
    assert.equal(node.scrollTop, 200, "viewport shrink preserves a reader's earlier position")
    node.clientHeight = 400
    // Lot fidelity F-C: followed growth, streaming renders and the reader's
    // own scrolls decided the same value again and again; it was stated once,
    // when it changed (the reader left the end). RETIRED: one dispatch -- one
    // render of the whole chat container -- per delta and per scroll event.
    ;(controller.handleChatScroll as () => void)()
    ;(controller.handleChatScroll as () => void)()
    flushFrame()
    assert.deepEqual(shownStatements, [false, true], "stated once when the thread opened, then only when it changed")

    shownConversationId = "thread-b"
    input.conversationId = "thread-b"
    controller = render()
    flushFrame()
    assert.equal(node.scrollTop, 800, "switching conversations resets to the new thread's end")
    assert.equal(observers[0].disconnected, true)
    node.scrollHeight = 1300
    observers[0].notify()
    flushFrame()
    assert.equal(node.scrollTop, 800, "a stale thread observer cannot move the new thread")
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify())
    flushFrame()
    assert.equal(node.scrollTop, 900, "the new thread's observer follows its own growth")
    assert.deepEqual(shownStatements, [false, true, false], "the new thread: stated once when it opened")
  } finally {
    for (const effect of effects) effect?.cleanup?.()
    globalThis.window = originalWindow
    globalThis.ResizeObserver = originalResizeObserver
  }
})

test("F-C render churn: an unchanged 'jump to latest' value is the same state, so nothing that reads it renders again", async () => {
  const { createInitialStudioState, studioReducer } = await import("../../app/studio/_state/studioReducer.ts")
  const initial = createInitialStudioState({ previewSession: null })
  assert.equal(initial.chat.showScrollToBottom, false)
  const same = studioReducer(initial, { type: "chat/setShowScrollToBottom", show: false })
  assert.equal(same, initial, "the same value returns the same state object")
  const shown = studioReducer(initial, { type: "chat/setShowScrollToBottom", show: true })
  assert.notEqual(shown, initial, "a change is a new state")
  assert.equal(shown.chat.showScrollToBottom, true)
  assert.equal(studioReducer(shown, { type: "chat/setShowScrollToBottom", show: true }), shown)
})

// 1.1.73.10 (owner, 23 Nov 2026): measured in the installed app, the sent
// message dropped 30 px when the "Working" row left as the answer's footer
// arrived. The end hold keeps that room so the view does not move.
test("the end hold keeps a followed transcript from dropping when its end shrinks", () => {
  const { resolveAgentChatEndHold, AGENT_CHAT_END_HOLD_MAX_PX } = timelineAnchoring
  // First measure: nothing held yet, nothing reserved.
  let hold = resolveAgentChatEndHold({ heldTotal: null, scrollHeight: 8436, spacer: 0 })
  assert.deepEqual(hold, { spacer: 0, heldTotal: 8436 })
  // The end shrinks by 30 px: the hold reserves exactly that, the total stays.
  hold = resolveAgentChatEndHold({ heldTotal: hold.heldTotal, scrollHeight: 8406, spacer: 0 })
  assert.deepEqual(hold, { spacer: 30, heldTotal: 8436 })
  // New content uses the reserved room first.
  hold = resolveAgentChatEndHold({ heldTotal: hold.heldTotal, scrollHeight: 8456, spacer: 30 })
  assert.deepEqual(hold, { spacer: 10, heldTotal: 8436 })
  hold = resolveAgentChatEndHold({ heldTotal: hold.heldTotal, scrollHeight: 8500, spacer: 10 })
  assert.deepEqual(hold, { spacer: 0, heldTotal: 8490 })
  // A large card leaving is held only up to the cap.
  hold = resolveAgentChatEndHold({ heldTotal: 9000, scrollHeight: 8000, spacer: 0 })
  assert.deepEqual(hold, { spacer: AGENT_CHAT_END_HOLD_MAX_PX, heldTotal: 8000 + AGENT_CHAT_END_HOLD_MAX_PX })
})

// 23 Dec 2026: an approval card made the viewport 200 px shorter; the column, which fills it, went with it.
test("the end hold reserves nothing for a viewport that changed height", () => {
  const { resolveAgentChatEndHold } = timelineAnchoring
  assert.deepEqual(
    resolveAgentChatEndHold({ heldTotal: 700, scrollHeight: 500, spacer: 0, viewport: { height: 500, heldHeight: 700 } }),
    { spacer: 0, heldTotal: 500 }, "a short conversation still fits")
  assert.deepEqual(
    resolveAgentChatEndHold({ heldTotal: 710, scrollHeight: 520, spacer: 10, viewport: { height: 500, heldHeight: 700 } }),
    { spacer: 10, heldTotal: 520 }, "room already held stays, none is added")
  assert.deepEqual(
    resolveAgentChatEndHold({ heldTotal: 8436, scrollHeight: 8406, spacer: 0, viewport: { height: 500, heldHeight: 500 } }),
    { spacer: 30, heldTotal: 8436 }, "with the same viewport, lost content is still held")
})

test("the end hold runs before paint and is released by a new turn", async () => {
  const hookSource = await fs.readFile(SCROLL_CONTROLLER_PATH, "utf8")
  assert.match(hookSource, /new ResizeObserver\(\(\) => \{[\s\S]{0,900}holdEndAgainstShrink\(node\)[\s\S]{0,80}if \(frame !== null\) return/,
    "the hold is applied synchronously in the resize callback, before the next paint")
  assert.match(hookSource, /anchorElementRef\.current = submittedUserMessage[\s\S]{0,200}setAnchorSpacerHeight\(0\)/,
    "a new sent turn releases the previous turn's hold")
  const applySource = hookSource.slice(hookSource.indexOf("function applyDecision"), hookSource.indexOf("function scrollChatToBottom"))
  assert.doesNotMatch(applySource, /setAnchorSpacerHeight\(\s*0\s*\)|:\s*0,\s*\)/, "a following decision must not wipe the hold")
})
