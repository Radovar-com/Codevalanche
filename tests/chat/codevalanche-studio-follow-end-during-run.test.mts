// Owner, 16 Nov 2026 (installed 1.1.69.7): while an agent works, a window left
// open at the bottom of its conversation must follow new content down, as in
// Claude or ChatGPT; scrolling up stops following and shows the jump arrow;
// returning to the bottom follows again. MEASURED BEFORE THIS FIX: after a send
// whose own message never rendered under the id the scroll owner waits for
// (a coordinator conversation, a message to a running agent, a desktop run's
// own copy of the prompt), the wait "held" for the whole run and the view
// stayed frozen at its position while rows kept arriving below it.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import * as markerResolution from "../../app/studio/_components/transcript/markerResolution.ts"
import * as scrollRestore from "../../app/studio/_components/transcript/scrollRestore.ts"
import * as readingPositionsDurable from "../../app/studio/_components/transcript/readingPositionsDurable.ts"
import * as revealRequest from "../../app/studio/_components/transcript/revealRequest.ts"
import * as olderHistoryTrigger from "../../app/studio/_components/transcript/olderHistoryTrigger.ts"
import * as timelineAnchoring from "../../app/studio/_components/containers/agentChatTimelineAnchoring.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const SCROLL_CONTROLLER_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/containers/useAgentChatScrollController.ts",
)

type Controller = Record<string, unknown>

async function mountScrollOwner() {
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
    "@/app/studio/_components/transcript/olderHistoryTrigger.ts": olderHistoryTrigger,
    "./agentChatTimelineAnchoring": timelineAnchoring,
  }
  const module = { exports: {} as Record<string, (input: Record<string, unknown>) => Controller> }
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
  const content = { getAttribute: (_name: string) => "thread-a" }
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
  // No message of the sent turn is ever on screen under the id the owner
  // waits for: `querySelectorAll` finds nothing.
  const node = {
    scrollHeight: 800, clientHeight: 400, scrollTop: 0, dataset: {} as Record<string, string>,
    firstElementChild: content,
    querySelector(selector: string) {
      return selector === '[data-testid="codevalanche-deferred-chat-transcript"]' ? content : null
    },
    querySelectorAll() { return [] },
    contains() { return false },
    getBoundingClientRect() { return { top: 0 } },
    scrollTo({ top }: { top: number }) {
      this.scrollTop = Math.min(top, Math.max(0, this.scrollHeight - this.clientHeight))
    },
  }
  const input = {
    workspaceId: "workspace", conversationId: "thread-a", conversationEntryCount: 1,
    latestRunId: null as string | null, pendingPromptId: null as string | null, pendingPromptCreatedAt: null,
    streamingContentLength: 100, noticeCount: 0, isRunningAgent: false,
    showScrollToBottom: false,
    dispatch: (action: { type: string; show?: boolean }) => {
      if (action.type === "chat/setShowScrollToBottom") input.showScrollToBottom = Boolean(action.show)
    },
  }
  let controller: Controller = {}
  const render = () => {
    hookIndex = 0
    controller = module.exports.useAgentChatScrollController(input)
    ;(controller.chatScrollRef as { current: unknown }).current = node
    pendingLayout.splice(0).forEach((effect) => effect())
    pending.splice(0).forEach((effect) => effect())
    return controller
  }
  const grow = (height: number) => {
    node.scrollHeight = height
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.notify())
    flushFrame()
  }
  const readerScrollsTo = (top: number) => {
    flushFrame()
    node.scrollTop = top
    ;(controller.handleChatScroll as () => void)()
    flushFrame()
  }
  const dispose = () => {
    for (const effect of effects) effect?.cleanup?.()
    globalThis.window = originalWindow
    globalThis.ResizeObserver = originalResizeObserver
  }
  return { node, input, render, grow, flushFrame, readerScrollsTo, dispose, controller: () => controller }
}

test("a send whose message never renders still follows the end while the run works", async () => {
  const owner = await mountScrollOwner()
  try {
    owner.render()
    owner.flushFrame()
    assert.equal(owner.node.scrollTop, 400, "the thread opens at its end")

    // The person sends; the run starts; its row never matches the waited-for id.
    ;(owner.controller().primeSubmittedTurnAutoFollow as () => void)()
    owner.input.pendingPromptId = "prompt-1"
    owner.input.isRunningAgent = true
    owner.input.latestRunId = "run-1"
    owner.render()
    owner.flushFrame()

    // New rows (answers, messages from other agents) arrive while it works.
    owner.node.scrollHeight = 1000
    owner.input.conversationEntryCount = 2
    owner.render()
    owner.flushFrame()
    assert.equal(owner.node.scrollTop, 600, "a new row follows the end during the run")

    owner.grow(1300)
    assert.equal(owner.node.scrollTop, 900, "growth inside a row (streamed text, Show all) follows the end too")
    owner.input.streamingContentLength += 500
    owner.node.scrollHeight = 1500
    owner.render()
    owner.flushFrame()
    assert.equal(owner.node.scrollTop, 1100, "streamed text follows the end")
    assert.equal(owner.input.showScrollToBottom, false, "no jump arrow while following")
  } finally {
    owner.dispose()
  }
})

test("scrolling up during a run stops following and shows the arrow; back at the end follows again", async () => {
  const owner = await mountScrollOwner()
  try {
    owner.render()
    owner.flushFrame()
    ;(owner.controller().primeSubmittedTurnAutoFollow as () => void)()
    owner.input.pendingPromptId = "prompt-1"
    owner.input.isRunningAgent = true
    owner.render()
    owner.flushFrame()

    owner.readerScrollsTo(100)
    assert.equal(owner.input.showScrollToBottom, true, "the jump arrow appears once the reader leaves the end")
    owner.input.conversationEntryCount = 3
    owner.node.scrollHeight = 1200
    owner.render()
    owner.grow(1400)
    assert.equal(owner.node.scrollTop, 100, "new content does not pull a reader who scrolled up")

    owner.readerScrollsTo(1000) // 1400 - 400: back at the end.
    assert.equal(owner.input.showScrollToBottom, false, "back at the end, the arrow goes away")
    owner.grow(1700)
    assert.equal(owner.node.scrollTop, 1300, "back at the end, following resumes")
    owner.input.conversationEntryCount = 4
    owner.node.scrollHeight = 1900
    owner.render()
    owner.flushFrame()
    assert.equal(owner.node.scrollTop, 1500, "and new rows follow again")
  } finally {
    owner.dispose()
  }
})

test("without a send, a run that is working follows the end (no wait involved)", async () => {
  const owner = await mountScrollOwner()
  try {
    owner.input.isRunningAgent = true
    owner.render()
    owner.flushFrame()
    owner.input.conversationEntryCount = 5
    owner.node.scrollHeight = 1600
    owner.render()
    owner.flushFrame()
    assert.equal(owner.node.scrollTop, 1200)
    owner.grow(2000)
    assert.equal(owner.node.scrollTop, 1600)
  } finally {
    owner.dispose()
  }
})
