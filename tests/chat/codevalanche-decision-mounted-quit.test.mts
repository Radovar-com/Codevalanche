import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { createCodevalancheStudioDecisionSends } from "../../app/studio/_components/codevalancheStudioDecisionSends.ts"
import * as video from "../../app/studio/_components/video/quit.ts"
import * as model from "../../app/studio/_components/codevalancheStudioQuitGateModel.ts"

const source = readFileSync(new URL("../../app/studio/_components/CodevalancheStudioQuitGate.tsx", import.meta.url), "utf8")
const component = ts.transpileModule(source, {
  fileName: "CodevalancheStudioQuitGate.tsx",
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const entry = { key: "card", title: "Day", conversationId: "chat", result: "Monday, keep the old page." }
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

// Run the actual component effects. The queue, close controller and their wiring are real.
// The renderer, outside services, time and the shell are local test doubles.
function mount(options: { decline?: boolean; refusedHide?: boolean; draftsPending?: boolean } = {}) {
  const page = new EventTarget()
  const signals: string[] = []
  const cleanups: (() => void)[] = []
  const timers = new Set<() => void>()
  const queue = createCodevalancheStudioDecisionSends({
    set(run) { timers.add(run); return run },
    clear(handle) { timers.delete(handle as () => void) },
  })
  let arms = 0
  const imports = new Map<string, unknown>([
    ["react", { useEffect(effect: () => void | (() => void)) {
      const cleanup = effect()
      if (cleanup) cleanups.push(cleanup)
    } }],
    ["@/app/studio/_components/useCodevalancheDesktopPowerActivity", { publishCodevalancheDesktopPowerActivitySnapshotNow() {} }],
    ["@/app/studio/_components/useCodevalancheRestartGate", {
      useCodevalancheRestartGate: () => ({ dialog: null, confirm: async () => options.decline ? "declined" : "confirmed" }),
    }],
    ["@/lib/desktop/settings/codevalancheDesktopSettingsClient", {}],
    ["@/lib/desktop/codevalancheDesktopStagedInstallClient", {}],
    ["@/lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit", {
      prepareCodevalancheDesktopUpdateInstallOnQuit: async () => ({}),
      commitCodevalancheDesktopUpdateInstallOnQuit: async () => { arms++ },
    }],
    ["@/lib/desktop/codevalancheDesktopUpdateUiContract", {}],
    ["@/components/ui/toast", { showToast() {} }],
    ["@/lib/localization/codevalancheStudioLocalization", { translateCodevalancheStudio: (key: string) => key }],
    ["./containers/studioDurableUiStateClient.ts", {
      CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT: "draft-not-saved",
      confirmStudioComposerDraftsBeforeQuit: async () => !options.draftsPending,
      flushStudioDurableWritesBeforeQuit: async () => {},
    }],
    ["./video/quit.ts", video],
    ["./codevalancheStudioDecisionSends.ts", { codevalancheStudioDecisionSends: queue }],
    ["./codevalancheStudioQuitGateModel.ts", {
      ...model,
      readCodevalancheDesktopCloseGate: () => (signal: string) => {
        signals.push(signal)
        return { ok: signal !== "accepted" || !options.refusedHide }
      },
    }],
  ])
  const target: { CodevalancheStudioQuitGate?: () => unknown } = {}
  runInNewContext(component, {
    exports: target, window: page,
    require(key: string) {
      assert.ok(imports.has(key), key)
      return imports.get(key)
    },
  }, { filename: "CodevalancheStudioQuitGate.tsx" })
  assert.ok(target.CodevalancheStudioQuitGate)
  target.CodevalancheStudioQuitGate()
  assert.deepEqual(signals, ["listening"])
  const close = () => page.dispatchEvent(new Event(model.CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT))
  return { page, queue, timers, close, signals, arms: () => arms, unmount: () => cleanups.reverse().forEach(fn => fn()) }
}

test("the mounted close handler waits for the selected text and never submits it twice", async t => {
  const f = mount()
  t.after(f.unmount)
  const sent: string[] = []
  let acknowledge!: () => void
  const receipt = new Promise<void>(resolve => { acknowledge = resolve })
  f.queue.schedule(entry, async () => { sent.push(entry.result); await receipt; return { ok: true } })
  const [delayed] = f.timers
  assert.equal(f.queue.read()[0].phase, "waiting")
  f.close()
  f.close()
  await settled()
  try {
    assert.equal(f.signals.includes("accepted"), true)
    assert.equal(f.signals.includes("quit"), false, "quit came before the answer was acknowledged")
    assert.equal(f.arms(), 0)
    assert.deepEqual(sent, [entry.result])
    assert.equal(f.queue.read()[0].phase, "sending")
    delayed()
  } finally { acknowledge() }
  await settled()
  assert.equal(f.queue.read()[0].phase, "sent")
  assert.equal(f.signals.filter(s => s === "quit").length, 1)
  assert.equal(f.arms(), 1)
  assert.deepEqual(sent, [entry.result])
})

test("a failed answer restores the mounted window and another close does not retry it", async t => {
  const f = mount()
  t.after(f.unmount)
  let attempts = 0
  f.queue.schedule(entry, async () => { attempts++; throw new Error("Offline") })
  for (let n = 1; n <= 2; n++) {
    f.close()
    await settled()
    assert.equal(f.signals.at(-1), "stay")
    assert.equal(f.signals.filter(s => s === "stay").length, n)
    assert.equal(f.signals.includes("quit"), false)
    assert.equal(f.arms(), 0)
    assert.equal(attempts, 1)
    assert.equal(f.queue.read()[0].error, "Offline")
    assert.equal(f.queue.read()[0].result, entry.result)
  }
  f.queue.dismiss(entry.key)
  f.close()
  await settled()
  assert.equal(f.signals.at(-1), "quit")
  assert.equal(attempts, 1)
})

test("a cancelled close, missing hide acknowledgement or pending draft leaves undo available", async () => {
  for (const options of [{ decline: true }, { refusedHide: true }, { draftsPending: true }]) {
    const f = mount(options)
    try {
      let count = 0
      f.queue.schedule(entry, async () => { count++; return { ok: true } })
      f.close()
      await settled()
      assert.equal(f.signals.at(-1), "stay")
      assert.equal(f.arms(), 0)
      assert.equal(count, 0)
      assert.equal(f.queue.undo(entry.key), true)
      assert.equal(f.timers.size, 0)
    } finally { f.unmount() }
  }
})

test("the page warns before reload, skips persisted pages and releases listeners on unmount", async () => {
  const f = mount()
  const hide = (persisted: boolean) => f.page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }))
  const canLeave = () => {
    const event = new Event("beforeunload", { cancelable: true })
    Object.defineProperty(event, "returnValue", { writable: true, value: false })
    return f.page.dispatchEvent(event)
  }
  const texts: string[] = []
  assert.equal(canLeave(), true)
  f.queue.schedule(entry, async () => { texts.push(entry.result); return { ok: true } })
  assert.equal(canLeave(), false)
  hide(true)
  await settled()
  assert.deepEqual(texts, [])
  hide(false)
  await settled()
  assert.deepEqual(texts, [entry.result])
  assert.equal(canLeave(), true)
  f.unmount()
  f.queue.schedule({ ...entry, key: "other" }, async () => { texts.push("unexpected"); return { ok: true } })
  hide(false)
  f.close()
  await settled()
  assert.equal(canLeave(), true)
  assert.equal(f.signals.at(-1), "not-listening")
  assert.deepEqual(texts, [entry.result])
  assert.equal(f.queue.undo("other"), true)
})

test("a stale timer cannot send an undone answer or replace a new choice on the same card", async t => {
  const f = mount()
  t.after(f.unmount)
  const sent: string[] = []
  f.queue.schedule(entry, async () => { sent.push("old"); return { ok: true } })
  const [stale] = f.timers
  assert.equal(f.queue.undo(entry.key), true)
  f.queue.schedule({ ...entry, result: "Tuesday" }, async () => { sent.push("Tuesday"); return { ok: true } })
  stale()
  await settled()
  assert.deepEqual(sent, [])
  assert.equal(f.queue.read()[0].phase, "waiting")
  f.close()
  await settled()
  assert.deepEqual(sent, ["Tuesday"])
  assert.equal(f.signals.at(-1), "quit")
})

test("the window stays open when Video refuses to discard a draft", async t => {
  const f = mount()
  t.after(f.unmount)
  t.after(video.registerVideoQuit(async () => false))
  f.close()
  await settled()
  assert.equal(f.signals.includes("accepted"), false)
  assert.equal(f.signals.at(-1), "stay")
  assert.equal(f.arms(), 0)
})

test("a late unconfirmed edit after the hide acknowledgement prevents quit", async t => {
  const f = mount()
  t.after(f.unmount)
  let checks = 0
  t.after(video.registerVideoQuit(async () => ++checks === 1))
  f.close()
  await settled()
  assert.equal(f.signals.includes("accepted"), true)
  assert.equal(f.signals.at(-1), "stay")
  assert.equal(f.arms(), 0)
})
