// drum-30 step 4 on 1.1.75.2 (26 Nov 2026), two runs in three: the place was saved while the
// finished turn was still on screen under its live id (desktop-assistant-cq_…) and the thread's
// list did not count it yet (savedTurns=0). Nothing scrolled after the list took the kept id, so
// after a restart the saved id was gone and the reader landed at the end. The place is saved
// again when the list changes.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import * as markerResolution from "../../app/studio/_components/transcript/markerResolution.ts"
import * as scrollRestore from "../../app/studio/_components/transcript/scrollRestore.ts"
import * as revealRequest from "../../app/studio/_components/transcript/revealRequest.ts"
import * as olderHistoryTrigger from "../../app/studio/_components/transcript/olderHistoryTrigger.ts"
import * as timelineAnchoring from "../../app/studio/_components/containers/agentChatTimelineAnchoring.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const KEY = "codevalanche-studio:reading-positions:v1"

class MemoryStorage {
  readonly map = new Map<string, string>()
  getItem(key: string) { return this.map.get(key) ?? null }
  setItem(key: string, value: string) { this.map.set(key, String(value)) }
  removeItem(key: string) { this.map.delete(key) }
}

test("the reader's place is saved again under the kept id once the thread lists the finished turn", async () => {
  const local = new MemoryStorage()
  const frames = new Map<number, () => void>()
  let nextFrame = 0
  const flushFrame = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback()) }
  const originalWindow = globalThis.window
  const originalDispatch = globalThis.dispatchEvent
  globalThis.window = {
    localStorage: local,
    addEventListener() {},
    requestAnimationFrame(callback: () => void) { const id = ++nextFrame; frames.set(id, callback); return id },
    cancelAnimationFrame(id: number) { frames.delete(id) },
  } as unknown as Window & typeof globalThis
  globalThis.dispatchEvent = () => true
  if (typeof globalThis.CustomEvent !== "function") {
    Object.assign(globalThis, { CustomEvent: class<T> extends Event { detail: T; constructor(type: string, init: { detail: T }) { super(type); this.detail = init.detail } } })
  }
  const durable = await import("../../app/studio/_components/transcript/readingPositionsDurable.ts")

  const source = await fs.readFile(path.join(REPO_ROOT, "app/studio/_components/containers/useAgentChatScrollController.ts"), "utf8")
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const refs: Array<{ current: unknown }> = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  const pending: Array<() => void> = []
  let hookIndex = 0
  const react = {
    useRef(initial: unknown) { const index = hookIndex++; return refs[index] ??= { current: initial } },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const index = hookIndex++
      const previous = effects[index]
      if (deps && previous?.deps && deps.length === previous.deps.length
        && deps.every((value, position) => Object.is(value, previous.deps?.[position]))) return
      pending.push(() => { previous?.cleanup?.(); effects[index] = { deps, cleanup: effect() || undefined } })
    },
  }
  const dependencies: Record<string, unknown> = {
    react: { ...react, useLayoutEffect: react.useEffect },
    "@/app/studio/_components/transcript/markerResolution.ts": markerResolution,
    "@/app/studio/_components/transcript/scrollRestore.ts": scrollRestore,
    "@/app/studio/_components/transcript/readingPositionsDurable.ts": durable,
    "@/app/studio/_components/transcript/revealRequest.ts": revealRequest,
    "@/app/studio/_components/transcript/olderHistoryTrigger.ts": olderHistoryTrigger,
    "./agentChatTimelineAnchoring": timelineAnchoring,
  }
  const module = { exports: {} as Record<string, (input: Record<string, unknown>) => Record<string, unknown>> }
  new Function("require", "module", "exports", compiled)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`)
    return dependencies[name]
  }, module, module.exports)

  let assistantId = "desktop-assistant-cq_live"
  const boundary = { getAttribute: (name: string) => name === "data-conversation-key" ? "thread-a" : null }
  const node = {
    scrollHeight: 10_000, clientHeight: 700, scrollTop: 0, dataset: {} as Record<string, string>,
    firstElementChild: null,
    querySelector(selector: string) { return selector === '[data-testid="codevalanche-deferred-chat-transcript"]' ? boundary : null },
    querySelectorAll() {
      return [{
        getAttribute: (name: string) => name === "data-message-id" ? assistantId : null,
        getBoundingClientRect: () => ({ top: 100 - node.scrollTop, bottom: 9_900 - node.scrollTop }),
      }]
    },
    getBoundingClientRect() { return { top: 0 } },
    scrollTo({ top }: { top: number }) { this.scrollTop = Math.min(top, Math.max(0, this.scrollHeight - this.clientHeight)) },
  }
  const input: Record<string, unknown> = {
    workspaceId: "w", conversationId: "thread-a", conversationEntryCount: 0, transcriptMessageIds: [] as string[],
    latestRunId: null, pendingPromptId: null, pendingPromptCreatedAt: null,
    streamingContentLength: 0, noticeCount: 0, isRunningAgent: false, showScrollToBottom: false,
    dispatch: () => {},
  }
  const render = () => {
    hookIndex = 0
    const controller = module.exports.useAgentChatScrollController(input)
    ;(controller.chatScrollRef as { current: unknown }).current = node
    pending.splice(0).forEach((effect) => effect())
    return controller
  }
  const kept = () => {
    durable.flushCodevalancheReadingPositions()
    return new Map(durable.parseCodevalancheReadingPositions(local.getItem(KEY))).get("w:thread-a")
  }
  try {
    let controller = render()
    flushFrame()
    node.scrollTop = 5_000 // The reader scrolls up to the middle of the answer.
    ;(controller.handleChatScroll as () => void)()
    assert.equal(kept()?.anchorMessageId, "desktop-assistant-cq_live", "saved under the id on screen")
    assert.equal(kept()?.followingEnd, false)

    // The thread now lists the turn under its kept id; the reader does not scroll.
    assistantId = "message:desktop-run-assistant:run_1"
    input.transcriptMessageIds = ["message:desktop-run-user:run_1", "message:desktop-run-assistant:run_1"]
    input.conversationEntryCount = 2
    controller = render()
    const place = kept()
    assert.equal(place?.anchorMessageId, "message:desktop-run-assistant:run_1", "saved again under the kept id")
    assert.equal(place?.totalTurns, 2)
    assert.equal(node.scrollTop, 5_000, "saving does not move the reader")

    // What the next boot does with it: the kept id is in the thread, so the place comes back.
    const restore = scrollRestore.resolveCodevalancheTranscriptScrollRestore({
      position: place ?? null, anchorRendered: true, anchorTurnIndex: 1, totalTurns: 2,
    })
    assert.equal(restore.action, "restore-anchor")
  } finally {
    for (const effect of effects) effect?.cleanup?.()
    globalThis.window = originalWindow
    globalThis.dispatchEvent = originalDispatch
  }
})
