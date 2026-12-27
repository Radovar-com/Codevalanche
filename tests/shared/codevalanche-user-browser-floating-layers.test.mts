import assert from "node:assert/strict"
import test from "node:test"
import {
  createCodevalancheTabCutoutSender,
  observeCodevalancheUserBrowserFloatingLayers,
  type CodevalancheUserBrowserFloatingLayers,
} from "../../lib/codevalanche/browser/codevalancheUserBrowserFloatingCover.ts"
import type { CodevalancheDesktopHostUserBrowserCutout } from "../../lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts"

const PAGE = { x: 700, y: 80, width: 500, height: 600 }
/** The app menu beside Minimize, hanging from the title bar into the page. */
const MENU = { x: 899.6, y: 36.4, width: 256, height: 420 }
const layer = (rectangle: typeof MENU, note = false) => ({
  getBoundingClientRect: () => rectangle,
  getAttribute: (name: string) => note && name === "data-codevalanche-floating-layer" ? "annotation-note" : null,
})
/** What the layers on screen ask of the page's window, read once. */
const asks = (input: { surface: typeof PAGE; layers: Array<ReturnType<typeof layer>>; canCut: boolean }) => {
  let asked: CodevalancheUserBrowserFloatingLayers = { freeze: false, cutouts: [] }
  observeCodevalancheUserBrowserFloatingLayers({
    document: { body: null, querySelectorAll: () => input.layers },
    surface: { getBoundingClientRect: () => input.surface, parentElement: null },
    createMutationObserver: () => null,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    canCut: () => input.canCut,
    readRadius: () => 12,
    onChange: (layers) => { asked = layers },
  })()
  return asked
}

test("a menu over the page opens the page's window at the menu's own place, in whole pixels", () => {
  assert.deepEqual(asks({ surface: PAGE, layers: [layer(MENU)], canCut: true }),
    { freeze: false, cutouts: [{ x: 899, y: 36, width: 257, height: 421, radius: 12 }] })
})

test("a layer elsewhere, or only touching the page's edge, asks nothing", () => {
  const beside = { x: 100, y: 100, width: 600, height: 300 }
  assert.deepEqual(asks({ surface: PAGE, layers: [layer(beside)], canCut: true }), { freeze: false, cutouts: [] })
  assert.deepEqual(asks({ surface: { x: 0, y: 0, width: 0, height: 0 }, layers: [layer(MENU)], canCut: true }), { freeze: false, cutouts: [] })
})

test("the page is frozen only for a layer that wants it still, or where its window cannot be opened", () => {
  assert.deepEqual(asks({ surface: PAGE, layers: [layer(MENU, true)], canCut: true }), { freeze: true, cutouts: [] })
  assert.deepEqual(asks({ surface: PAGE, layers: [layer(MENU)], canCut: false }), { freeze: true, cutouts: [] })
  assert.deepEqual(asks({ surface: PAGE, layers: Array.from({ length: 17 }, () => layer(MENU)), canCut: true }), { freeze: true, cutouts: [] })
})

test("a closing menu gives the page back at once, before it leaves an empty opening behind", () => {
  let state = "open"
  const frames: Array<() => void> = []
  const reported: CodevalancheUserBrowserFloatingLayers[] = []
  const menu = { getBoundingClientRect: () => MENU, firstElementChild: { getAttribute: (name: string) => name === "data-state" ? state : null } }
  const stop = observeCodevalancheUserBrowserFloatingLayers({
    document: { body: null, querySelectorAll: () => [menu] },
    surface: { getBoundingClientRect: () => PAGE, parentElement: null },
    createMutationObserver: () => null,
    requestAnimationFrame: (callback) => frames.push(callback),
    cancelAnimationFrame: () => undefined,
    canCut: () => true,
    readRadius: () => 0,
    onChange: (layers) => reported.push(layers),
  })
  frames.shift()!()
  assert.equal(reported.length, 1, "a menu that stays put is reported once")
  state = "closed"
  frames.shift()!()
  assert.deepEqual(reported.at(-1), { freeze: false, cutouts: [] })
  stop()
})

test("the shell gets one call at a time and always the newest place, then a whole page at the end", async () => {
  const cutout = (x: number): CodevalancheDesktopHostUserBrowserCutout => ({ x, y: 0, width: 10, height: 10, radius: 0 })
  const sent: number[][] = []
  const answers: Array<(answer: { ok: boolean }) => void> = []
  let refusals = 0
  const settle = async (ok: boolean) => { answers.shift()!({ ok }); await new Promise((resolve) => setImmediate(resolve)) }
  const sender = createCodevalancheTabCutoutSender({
    tabId: "tab_1",
    bridge: { setTabCutouts: (_tabId, cutouts) => { sent.push(cutouts.map(({ x }) => x)); return new Promise((resolve) => answers.push(resolve)) } },
    onRefused: () => { refusals += 1 },
  })
  sender.set([])
  sender.set([cutout(1)])
  await new Promise((resolve) => setImmediate(resolve))
  sender.set([cutout(2)])
  sender.set([cutout(3)])
  assert.deepEqual(sent, [[1]])
  await settle(true)
  assert.deepEqual(sent, [[1], [3]])
  sender.dispose()
  await settle(true)
  assert.deepEqual(sent, [[1], [3], []])
  await settle(false)
  assert.equal(refusals, 0, "a tab closed with its pane refuses nothing that matters")
})
