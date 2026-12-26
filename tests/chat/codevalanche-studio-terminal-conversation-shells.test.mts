/**
 * Owner, 14 Oct 2026, afternoon: "what I activate from the side menu in a
 * conversation must stay ONLY on that conversation; if I move to another
 * conversation nothing is activated". And, evening: the terminal's ⋮ menu
 * sets the cursor style, blinking, copy on select and scrollback, as in
 * Claude's terminal.
 *
 * What is proven here, each on the real module:
 *   - the record of whose shells are whose: claim, release, a New task's
 *     shells going with the conversation it becomes, its bound, and the
 *     window's local storage it lives in (f39: it outlives a restart);
 *   - a conversation's view of the window's tabs, and the rule that
 *     recognises a New task becoming a conversation;
 *   - how the ⋮ menu's choices become xterm options, the size a new shell
 *     starts at, and Copy on select's clipboard write;
 *   - where those choices are kept: the settings file's terminal block, only
 *     the changed fields, as a compare-and-set, published to the other windows;
 *   - the terminal hook, mounted in Chromium with a fake desktop bridge:
 *     X → Y → X keeps X's shell running (nothing is closed), Y sees none of
 *     it and opens its own, keystrokes and output go to the shell on screen,
 *     a New task's shell goes with the conversation it becomes (also when its
 *     Terminal was closed meanwhile), a shell nobody owns is taken by the
 *     first conversation that opens the Terminal, and CLI sign-in still lands
 *     in the conversation that asked.
 */

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test, { after, type TestContext } from "node:test"

import { chromium, type Browser } from "@playwright/test"

import {
  CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX,
  CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY,
  buildCodevalancheStudioTerminalConversationKey,
  createCodevalancheStudioTerminalShellOwners,
  isCodevalancheStudioTerminalDraftHandoff,
  restrictCodevalancheStudioTerminalTabs,
  type CodevalancheStudioTerminalConversation,
} from "../../app/studio/_components/codevalancheStudioTerminalShellOwners.ts"
import {
  CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS,
  applyCodevalancheStudioTerminalDisplay,
  copyCodevalancheStudioTerminalSelection,
  estimateCodevalancheStudioTerminalGeometry,
} from "../../app/studio/_components/codevalancheStudioTerminalDisplay.ts"
import { saveCodevalancheDesktopTerminalDisplay } from "../../app/studio/_components/codevalancheStudioTerminalDisplaySave.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import type { CodevalancheDesktopSettingsClientResult } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import type { CodevalancheTerminalAppearance } from "../../lib/ui/codevalanche-terminal-appearance.ts"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, String(value)),
  }
}

// --- whose shells are whose ---------------------------------------------------

test("the terminal pane's conversation target derives its identifiers from Workspace rows", async () => {
  const owners = await fs.readFile(new URL("../../app/studio/_components/codevalancheStudioTerminalShellOwners.ts", import.meta.url), "utf8")
  assert.match(owners, /type CodevalancheStudioTerminalConversation = Readonly<Pick<CodevalancheWorkspaceConversationSummary, "workspaceId">/)
  assert.match(owners, /conversationId: CodevalancheWorkspaceConversationSummary\["id"\] \| typeof DRAFT_WORKSPACE_CONVERSATION_ID \| null/)
  assert.match(owners, /conversations\?: readonly Readonly<Pick<CodevalancheWorkspaceConversationSummary, "id">>\[\]/)
  assert.match(owners, /export type \{ CodevalancheStudioTerminalConversation \}/)
})

test("a shell is one conversation's: claimed, moved, released, and remembered on screen", () => {
  const owners = createCodevalancheStudioTerminalShellOwners({ storage: () => null })
  const x = buildCodevalancheStudioTerminalConversationKey("w1", "x")
  const y = buildCodevalancheStudioTerminalConversationKey("w1", "y")
  let heard = 0
  const unsubscribe = owners.subscribe(() => { heard += 1 })
  const before = owners.version()

  assert.equal(owners.has(x), false)
  owners.claim(x, "s1")
  owners.claim(x, "s2")
  owners.claim(y, "s3")
  assert.deepEqual(owners.shellsOf(x), ["s1", "s2"])
  assert.equal(owners.ownerOf("s3"), y)
  assert.equal(owners.ownerOf("nobody's"), null)
  assert.equal(owners.has(x), true)
  assert.equal(heard, 3)
  assert.ok(owners.version() > before, "every change is a new version for useSyncExternalStore")

  owners.claim(x, "s1")
  assert.equal(heard, 3, "claiming a conversation's own shell again changes nothing")
  owners.claim(y, "s2")
  assert.deepEqual(owners.shellsOf(x), ["s1"], "a shell is never two conversations'")
  assert.deepEqual(owners.shellsOf(y), ["s3", "s2"])

  owners.rememberActive(x, "s1")
  assert.equal(owners.activeOf(x), "s1")
  owners.release(["s1"])
  assert.equal(owners.has(x), false, "a conversation whose last shell is gone has none")
  assert.equal(owners.activeOf(x), null, "nor a shell to come back to")
  owners.release([])
  owners.release(["unknown"])
  assert.deepEqual(owners.shellsOf(y), ["s3", "s2"])
  assert.equal(heard, 5, "the move and the release were each heard")
  unsubscribe()
  owners.claim(x, "s4")
  assert.equal(heard, 5, "an unsubscribed listener hears nothing more")
})

test("a New task's shells go with the conversation it becomes, with the one it had on screen", () => {
  const owners = createCodevalancheStudioTerminalShellOwners({ storage: () => null })
  const draft = buildCodevalancheStudioTerminalConversationKey("w1", null)
  assert.equal(draft, buildCodevalancheStudioTerminalConversationKey("w1", "draft-new"), "no conversation id is the project's New task")
  const created = buildCodevalancheStudioTerminalConversationKey("w1", "c-new")
  owners.claim(draft, "s1")
  owners.claim(draft, "s2")
  owners.rememberActive(draft, "s1")
  owners.handOff(draft, created)
  assert.deepEqual(owners.shellsOf(created), ["s1", "s2"])
  assert.equal(owners.has(draft), false, "the next New task starts with no shells")
  assert.equal(owners.activeOf(created), "s1")
  assert.equal(owners.activeOf(draft), null)
  const version = owners.version()
  owners.handOff(draft, created)
  owners.handOff(created, created)
  assert.equal(owners.version(), version, "nothing to move moves nothing")
})

test(`the record keeps ${CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX} conversations with shells, the least recently touched forgotten first`, () => {
  assert.equal(CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_MAX, 100)
  const owners = createCodevalancheStudioTerminalShellOwners({ storage: () => null, max: 3 })
  for (const name of ["a", "b", "c"]) owners.claim(`w\u0000${name}`, `s-${name}`)
  owners.claim("w\u0000a", "s-a2")
  owners.claim("w\u0000d", "s-d")
  assert.equal(owners.has("w\u0000b"), false, "b was touched least recently")
  assert.equal(owners.ownerOf("s-b"), null, "its shell belongs to nobody now (the first Terminal takes it)")
  assert.deepEqual(owners.shellsOf("w\u0000a"), ["s-a", "s-a2"])
  assert.equal(owners.has("w\u0000c"), true)
  assert.equal(owners.has("w\u0000d"), true)
})

test("the record lives in the window's session storage: a reload keeps it, a damaged or blocked one is nobody's", () => {
  const storage = memoryStorage()
  const first = createCodevalancheStudioTerminalShellOwners({ storage: () => storage })
  first.claim("w1\u0000x", "s1")
  first.claim("w1\u0000y", "s2")
  assert.deepEqual(JSON.parse(storage.items.get(CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY)!), {
    v: 1, owners: [["w1\u0000x", ["s1"]], ["w1\u0000y", ["s2"]]],
  })
  const reloaded = createCodevalancheStudioTerminalShellOwners({ storage: () => storage })
  assert.equal(reloaded.ownerOf("s1"), "w1\u0000x")
  assert.deepEqual(reloaded.shellsOf("w1\u0000y"), ["s2"])

  for (const damaged of [
    "{not json",
    JSON.stringify({ v: 2, owners: [["w1\u0000x", ["s1"]]] }),
    JSON.stringify({ v: 1, owners: "s1" }),
  ]) {
    storage.items.set(CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY, damaged)
    assert.equal(createCodevalancheStudioTerminalShellOwners({ storage: () => storage }).ownerOf("s1"), null, damaged)
  }
  storage.items.set(CODEVALANCHE_STUDIO_TERMINAL_SHELL_OWNERS_STORAGE_KEY, JSON.stringify({
    v: 1, owners: [["w1\u0000x", ["s1", 7, "", "s1"]], [3, ["s9"]], ["w1\u0000z", []], "junk"],
  }))
  const partial = createCodevalancheStudioTerminalShellOwners({ storage: () => storage })
  assert.deepEqual(partial.shellsOf("w1\u0000x"), ["s1"], "only well-formed entries are read")
  assert.equal(partial.ownerOf("s9"), null)
  assert.equal(partial.has("w1\u0000z"), false)

  const blocked = createCodevalancheStudioTerminalShellOwners({
    storage: () => ({
      getItem() { throw new Error("SecurityError") },
      setItem() { throw new Error("QuotaExceededError") },
    }),
  })
  blocked.claim("w1\u0000x", "s1")
  assert.equal(blocked.ownerOf("s1"), "w1\u0000x", "a blocked store keeps the record for this page")
})

test("a conversation sees its own shells of the window's tabs, on the one it had on screen", () => {
  type Tabs = Parameters<typeof restrictCodevalancheStudioTerminalTabs>[0]
  const session = (sessionId: string) => ({ sessionId }) as unknown as Tabs["sessions"][string]
  const tabs = {
    sessions: { s1: session("s1"), s2: session("s2"), s3: session("s3"), s4: session("s4") },
    order: ["s1", "s2", "s3", "s4"],
    activeSessionId: "s4",
  } as unknown as Tabs
  assert.equal(restrictCodevalancheStudioTerminalTabs(tabs, new Set(["s1", "s2", "s3", "s4"]), null), tabs, "all of them: the same tabs")
  const mine = restrictCodevalancheStudioTerminalTabs(tabs, new Set(["s3", "s1"]), null)
  assert.deepEqual(mine.order, ["s1", "s3"], "in the window's order")
  assert.deepEqual(Object.keys(mine.sessions), ["s1", "s3"])
  assert.equal(mine.activeSessionId, "s3", "another conversation's shell is active: its newest")
  assert.equal(restrictCodevalancheStudioTerminalTabs(tabs, new Set(["s3", "s1"]), "s1").activeSessionId, "s1", "the one it had on screen")
  assert.equal(restrictCodevalancheStudioTerminalTabs(tabs, new Set(["s3", "s1"]), "s4").activeSessionId, "s3", "never another's")
  assert.equal(restrictCodevalancheStudioTerminalTabs(tabs, new Set(["s4", "s2"]), "s2").activeSessionId, "s4", "the active one, if it is its own")
  const none = restrictCodevalancheStudioTerminalTabs(tabs, new Set(), "s1")
  assert.deepEqual({ order: none.order, active: none.activeSessionId }, { order: [], active: null })
})

test("a New task becomes a conversation: the draft, to a conversation not listed when it was entered, in the same project, with no shells", () => {
  const source: CodevalancheStudioTerminalConversation = { workspaceId: "w1", conversationId: "draft-new", conversations: [{ id: "x" }] }
  const listed = new Set(source.conversations?.map(conversation => conversation.id))
  const draft = { workspaceId: source.workspaceId, conversationId: source.conversationId, listedConversationIds: listed }
  const handoff = (from: typeof draft | { workspaceId: string | null; conversationId: string | null; listedConversationIds: Set<string> }, to: { workspaceId: string; conversationId: string | null }, toHasOwn = false) =>
    isCodevalancheStudioTerminalDraftHandoff({ from, to, toHasOwn })
  assert.equal(handoff(draft, { workspaceId: "w1", conversationId: "c-new" }), true)
  assert.equal(handoff({ ...draft, conversationId: null }, { workspaceId: "w1", conversationId: "c-new" }), true, "no id is the draft")
  assert.equal(handoff(draft, { workspaceId: "w1", conversationId: "x" }), false, "a listed conversation is another one")
  assert.equal(handoff(draft, { workspaceId: "w1", conversationId: "c-new" }, true), false, "one with shells of its own keeps its own")
  assert.equal(handoff(draft, { workspaceId: "w2", conversationId: "c-new" }), false, "another project")
  assert.equal(handoff({ ...draft, workspaceId: null }, { workspaceId: "w1", conversationId: "c-new" }), false)
  assert.equal(handoff({ ...draft, conversationId: "x" }, { workspaceId: "w1", conversationId: "c-new" }), false, "only a New task hands over")
  assert.equal(handoff(draft, { workspaceId: "w1", conversationId: null }), false, "a draft to a draft is no conversation")
})

// --- the ⋮ menu's choices ---------------------------------------------------------

test("the ⋮ menu's choices become the terminal's options; an unfocused block is an outline", () => {
  const appearance = {
    fontFamily: "monospace", fontSize: 13, fontWeight: 400, fontWeightBold: 700,
    cursorStyle: "bar", cursorInactiveStyle: "bar", cursorWidth: 1,
    theme: { background: "#1e2226", foreground: "#e6e6e6" },
  } as unknown as CodevalancheTerminalAppearance
  const block = applyCodevalancheStudioTerminalDisplay(appearance, { cursorStyle: "block", cursorBlink: false, copyOnSelect: true, scrollbackLines: 50_000 })
  assert.deepEqual(
    { cursorStyle: block.cursorStyle, cursorInactiveStyle: block.cursorInactiveStyle, cursorBlink: block.cursorBlink, scrollback: block.scrollback },
    { cursorStyle: "block", cursorInactiveStyle: "outline", cursorBlink: false, scrollback: 50_000 },
  )
  assert.equal(block.theme, appearance.theme, "the colours and font are the appearance's")
  assert.equal(block.fontSize, 13)
  assert.equal("copyOnSelect" in block, false, "copy on select is the surface's, not xterm's")
  for (const style of ["bar", "underline"] as const) {
    const options = applyCodevalancheStudioTerminalDisplay(appearance, { cursorStyle: style, cursorBlink: true, copyOnSelect: false, scrollbackLines: 1_000 })
    assert.deepEqual([options.cursorStyle, options.cursorInactiveStyle, options.cursorBlink, options.scrollback], [style, style, true, 1_000])
  }
})

test("a new shell starts at the size of the area it is shown in, not 80 columns wrapped into a narrow pane", () => {
  assert.deepEqual(estimateCodevalancheStudioTerminalGeometry({ width: 640, height: 400, fontSize: 13 }), { cols: 82, rows: 25 })
  assert.deepEqual(estimateCodevalancheStudioTerminalGeometry({ width: 380, height: 300, fontSize: 13 }), { cols: 48, rows: 19 })
  assert.deepEqual(estimateCodevalancheStudioTerminalGeometry({ width: 60, height: 20, fontSize: 13 }), { cols: 20, rows: 5 }, "never below a usable minimum")
  for (const unmeasured of [{ width: 0, height: 400, fontSize: 13 }, { width: 640, height: Number.NaN, fontSize: 13 }, { width: 640, height: 400, fontSize: 0 }]) {
    assert.deepEqual(estimateCodevalancheStudioTerminalGeometry(unmeasured), { cols: 80, rows: 24 }, "nothing to measure: the classic size")
  }
})

test("Copy on select writes the selection to the clipboard, quietly when the clipboard refuses", async () => {
  assert.ok(CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS > 0 && CODEVALANCHE_STUDIO_TERMINAL_COPY_ON_SELECT_DELAY_MS <= 250)
  const written: string[] = []
  assert.equal(await copyCodevalancheStudioTerminalSelection("Get-Location", { writeText: async (text) => { written.push(text) } }), true)
  assert.deepEqual(written, ["Get-Location"])
  assert.equal(await copyCodevalancheStudioTerminalSelection("", { writeText: async (text) => { written.push(text) } }), false)
  assert.equal(await copyCodevalancheStudioTerminalSelection("x", { writeText: async () => { throw new Error("NotAllowedError") } }), false)
  assert.equal(await copyCodevalancheStudioTerminalSelection("x", null), false)
  assert.deepEqual(written, ["Get-Location"])
})

function settingsResult(overrides: Partial<CodevalancheDesktopSettingsClientResult> = {}): CodevalancheDesktopSettingsClientResult {
  return {
    ok: true,
    settings: createDefaultCodevalancheDesktopSettings(),
    providerReadiness: [],
    source: "file",
    settingsPath: null,
    writable: true,
    error: null,
    revision: "r1",
    ...overrides,
  } as unknown as CodevalancheDesktopSettingsClientResult
}

test("a ⋮ choice is kept in the settings file's terminal block: only that field, written on the document read, and published", async () => {
  const current = createDefaultCodevalancheDesktopSettings()
  assert.ok(current.terminal)
  const stored = settingsResult({
    settings: { ...current, terminal: { ...current.terminal, integratedShell: "cmd", cursorStyle: "underline" } },
    revision: "r7",
    runtimeInventory: { marker: "inventory" } as unknown as CodevalancheDesktopSettingsClientResult["runtimeInventory"],
  })
  const saves: Array<{ settings: typeof current; options: unknown }> = []
  const published: CodevalancheDesktopSettingsClientResult[] = []
  const ok = await saveCodevalancheDesktopTerminalDisplay({ scrollbackLines: 50_000 }, {
    read: async () => stored,
    save: (async (settings: typeof current, _fetch: unknown, options: unknown) => {
      saves.push({ settings, options })
      return settingsResult({ settings, revision: "r8" })
    }) as never,
    publish: (result) => published.push(result),
  })
  assert.equal(ok, true)
  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0]!.options, { expectedRevision: "r7" }, "a compare-and-set on the document read")
  assert.deepEqual(saves[0]!.settings.terminal, {
    integratedShell: "cmd", cursorStyle: "underline", cursorBlink: true, copyOnSelect: false, scrollbackLines: 50_000,
  }, "only the changed field; the shell and the other choices are kept")
  assert.deepEqual({ ...saves[0]!.settings, terminal: null }, { ...stored.settings, terminal: null }, "nothing outside the terminal block moves")
  assert.equal(published.length, 1)
  assert.equal(published[0]!.revision, "r8")
  assert.deepEqual(published[0]!.runtimeInventory, { marker: "inventory" }, "the accounts and CLIs the write did not touch are carried over")
})

test("a ⋮ choice the settings file could not take is not published, and says so", async () => {
  let saved = 0
  const published: unknown[] = []
  const publish = (result: unknown) => published.push(result)
  const save = (async () => { saved += 1; return settingsResult({ ok: false, error: "conflict" }) }) as never
  assert.equal(await saveCodevalancheDesktopTerminalDisplay({ cursorBlink: false }, { read: async () => settingsResult({ ok: false }), save, publish }), false)
  assert.equal(await saveCodevalancheDesktopTerminalDisplay({ cursorBlink: false }, { read: async () => { throw new Error("offline") }, save, publish }), false)
  assert.equal(saved, 0, "nothing is written over a document that was not read")
  assert.equal(await saveCodevalancheDesktopTerminalDisplay({ cursorBlink: false }, { read: async () => settingsResult(), save, publish }), false)
  assert.equal(await saveCodevalancheDesktopTerminalDisplay({ cursorBlink: false }, {
    read: async () => settingsResult(),
    save: (async () => { throw new Error("offline") }) as never,
    publish,
  }), false)
  assert.equal(saved, 1)
  assert.deepEqual(published, [])
})

test("a kept ⋮ choice is announced on the settings event, as a change that reloads no models", async (t) => {
  const target = new EventTarget()
  const previous = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = target
  t.after(() => { (globalThis as { window?: unknown }).window = previous })
  const heard: Array<{ settingsResult: CodevalancheDesktopSettingsClientResult; modelAuthorityChanged: boolean }> = []
  target.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, (event) => heard.push((event as CustomEvent).detail))
  assert.equal(await saveCodevalancheDesktopTerminalDisplay({ copyOnSelect: true }, {
    read: async () => settingsResult(),
    save: (async (settings: unknown) => settingsResult({ settings: settings as never, revision: "r2" })) as never,
  }), true)
  assert.equal(heard.length, 1)
  assert.equal(heard[0]!.modelAuthorityChanged, false)
  assert.ok(heard[0]!.settingsResult.settings.terminal)
  assert.equal(heard[0]!.settingsResult.settings.terminal.copyOnSelect, true)
})

// --- the terminal hook, mounted ---------------------------------------------------

type HarnessState = {
  ready: boolean
  mounted: boolean
  calls: unknown[][]
  writes: Array<[string, string]>
  sessions: string[]
  activeSessionId: string | null
  acceptsInput: boolean
  handled: boolean
  conversationKey: string | null
  adoption: string
  liveWorkspaceSession: boolean
}

let browser: Browser | undefined
after(async () => { await browser?.close() })

async function mountHook(t: TestContext, saved: Record<string, string> = {}) {
  browser ??= await chromium.launch({ headless: true })
  const page = await browser.newPage()
  t.after(() => page.close())
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  // The page has no origin, so no storage of its own: this one can be carried to the next start.
  await page.evaluate((items) => {
    const kept = new Map(Object.entries(items))
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, String(value)),
      removeItem: (key: string) => void kept.delete(key),
      dump: () => Object.fromEntries(kept),
    } })
  }, saved)
  await page.addScriptTag({ content: await buildHookBundle() })
  assert.deepEqual(pageErrors, [], "the terminal hook must load")
  try { await page.waitForFunction(() => (globalThis as { __terminalShells?: unknown }).__terminalShells !== undefined) }
  catch (error) { throw new Error(`terminal fixture did not mount: ${pageErrors.join(" | ")}`, { cause: error }) }
  // Values travel as arguments, never through function source text.
  const call = <T,>(method: string, ...args: unknown[]) => page.evaluate(
    ({ method, args }) => (globalThis as unknown as Record<string, Record<string, (...values: unknown[]) => unknown>>)
      .__terminalShells![method]!(...args),
    { method, args },
  ) as Promise<T>
  const read = () => call<HarnessState>("read")
  const until = async (predicate: (state: HarnessState) => boolean, what: string) => {
    const deadline = performance.now() + 3000
    do {
      const state = await read()
      if (state.ready && predicate(state)) return state
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    } while (performance.now() < deadline)
    return assert.fail(`timed out waiting for ${what}: ${JSON.stringify(await read())}`)
  }
  const conversation = (conversationId: string | null, listed: string[], workspaceId = "w1") =>
    ({ workspaceId, conversationId, conversations: listed.map((id) => ({ id })) })
  return { page, pageErrors, call, read, until, conversation }
}

const closes = (state: HarnessState) => state.calls.filter((entry) => entry[0] === "close")

test("X → Y → X: X's shell keeps running out of sight, Y sees none and opens its own, and each gets its own keystrokes", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("start", conversation("x", ["x", "y"]))
  await until((state) => state.adoption === "available", "the host's shells to be asked for")

  await call("open")
  let state = await until((current) => current.sessions.length === 1 && current.acceptsInput, "X's shell to run")
  assert.deepEqual(state.sessions, ["s1"])
  await call("watch", "s1")
  await call("emit", { type: "data", sessionId: "s1", data: "PS C:\\workspace> ", fromOffset: 0, toOffset: 17, drops: null })
  await until((current) => current.writes.length === 1, "X's prompt on X's screen")

  await call("select", conversation("y", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000y", "Y on screen")
  assert.deepEqual(state.sessions, [], "Y sees none of X's shells")
  assert.equal(state.activeSessionId, null)
  assert.equal(state.acceptsInput, false)
  await call("type", "Get-ChildItem\r")
  assert.equal((await until(() => true, "")).calls.some((entry) => entry[0] === "write"), false, "nothing typed in Y reaches X's shell")
  // X's shell keeps printing out of sight; no screen shows it, and the host
  // keeps it for the replay when X is back.
  await call("emit", { type: "data", sessionId: "s1", data: "still running", fromOffset: 17, toOffset: 30, drops: null })

  await call("open")
  state = await until((current) => current.sessions.length === 1 && current.acceptsInput, "Y's own shell")
  assert.deepEqual(state.sessions, ["s2"])
  await call("type", "dir\r")
  state = await until((current) => current.calls.some((entry) => entry[0] === "write"), "Y's keystrokes")
  assert.deepEqual(state.calls.filter((entry) => entry[0] === "write"), [["write", "s2", "dir\r"]])

  await call("select", conversation("x", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000x", "X back on screen")
  assert.deepEqual(state.sessions, ["s1"], "X's shell is back, as it was")
  assert.equal(state.activeSessionId, "s1")
  assert.equal(state.acceptsInput, true)
  await call("type", "pwd\r")
  state = await until((current) => current.calls.filter((entry) => entry[0] === "write").length === 2, "X's keystrokes")
  assert.deepEqual(state.calls.filter((entry) => entry[0] === "write").at(-1), ["write", "s1", "pwd\r"])
  assert.deepEqual(closes(state), [], "switching conversations never stops a shell")
  assert.deepEqual(state.writes, [["s1", "PS C:\\workspace> "]], "a hidden conversation's output is not written to the screen on show")

  // Closing X's shell closes that one only; Y's keeps running.
  await call("close", "s1")
  state = await until((current) => current.sessions.length === 0, "X's shell closed")
  assert.deepEqual(closes(state), [["close", "s1"]])
  await call("select", conversation("y", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000y", "Y on screen again")
  assert.deepEqual(state.sessions, ["s2"])
  assert.deepEqual(pageErrors, [])
})

test("a New task's shell goes with the conversation it becomes, and the next New task starts with none", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("start", conversation("draft-new", ["x"]))
  await until((state) => state.adoption === "available", "the host's shells to be asked for")
  await call("open")
  await until((state) => state.sessions.length === 1 && state.acceptsInput, "the New task's shell")

  // The first message creates the conversation: it was not listed a moment ago.
  await call("select", conversation("c-new", ["c-new", "x"]))
  let state = await until((current) => current.conversationKey === "w1\u0000c-new", "the new conversation")
  assert.deepEqual(state.sessions, ["s1"], "the shell stays on screen, running")
  assert.equal(state.activeSessionId, "s1")
  assert.equal(state.acceptsInput, true)

  await call("select", conversation("x", ["c-new", "x"]))
  state = await until((current) => current.conversationKey === "w1\u0000x", "another conversation")
  assert.deepEqual(state.sessions, [])
  await call("select", conversation("draft-new", ["c-new", "x"]))
  state = await until((current) => current.conversationKey === "w1\u0000draft-new", "a New task again")
  assert.deepEqual(state.sessions, [], "the shell went with its conversation; a new New task has none")
  await call("select", conversation("c-new", ["c-new", "x"]))
  state = await until((current) => current.conversationKey === "w1\u0000c-new", "the conversation again")
  assert.deepEqual(state.sessions, ["s1"])
  assert.deepEqual(closes(state), [])
  assert.deepEqual(pageErrors, [])
})

test("a New task's shell goes with its conversation also when the Terminal was closed meanwhile", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("start", conversation("draft-new", ["x"]))
  await until((state) => state.adoption === "available", "the host's shells to be asked for")
  await call("open")
  await until((state) => state.sessions.length === 1 && state.acceptsInput, "the New task's shell")

  await call("unmount")
  await call("select", conversation("c-new", ["c-new", "x"]))
  await call("mount")
  const state = await until((current) => current.mounted && current.adoption === "available" && current.sessions.length === 1, "the Terminal opened again")
  assert.equal(state.conversationKey, "w1\u0000c-new")
  assert.deepEqual(state.sessions, ["s1"], "the shell the New task opened is the conversation's")
  assert.equal(state.liveWorkspaceSession, true, "its own running shell: no second shell is opened for it")
  assert.deepEqual(closes(state), [])
  assert.deepEqual(pageErrors, [])
})

test("a shell nobody owns is taken by the first conversation that opens the Terminal, if it runs in this project", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("seed", [
    { sessionId: "h1", workspaceRoot: "C:/workspace" },
    { sessionId: "h2", workspaceRoot: "C:/other-project" },
    { sessionId: "h3", workspaceRoot: "" },
  ])
  await call("start", conversation("x", ["x", "y"]))
  let state = await until((current) => current.adoption === "available" && current.sessions.length > 0, "the host's shells to be adopted")
  assert.deepEqual(state.sessions, ["h1", "h3"], "this project's (and an unattributed one), not another project's")
  assert.equal(state.liveWorkspaceSession, true)

  await call("select", conversation("y", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000y", "Y on screen")
  assert.deepEqual(state.sessions, [], "X took them first")
  assert.deepEqual(await call("adopt"), [], "Y asking the host again takes nothing of X's")
  state = await until(() => true, "")
  assert.deepEqual(state.sessions, [])

  await call("select", conversation("x", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000x", "X again")
  assert.deepEqual(state.sessions, ["h1", "h3"])
  assert.deepEqual(closes(state), [])
  assert.deepEqual(pageErrors, [])
})

// ui-1141 (9 Nov 2026): several projects may share one folder, each by its own
// id. A shell nobody owns used to be taken by folder alone, so the first project
// on a shared folder took the other's shells. The host now keeps the project a
// shell was opened in, and a project takes only its own (or an untagged one).
test("on a folder two projects share, each takes only its own shells, and a new one names its project", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("seed", [
    { sessionId: "h1", workspaceRoot: "C:/workspace", workspaceId: "w2" },
    { sessionId: "h2", workspaceRoot: "C:/workspace", workspaceId: "w1" },
    { sessionId: "h3", workspaceRoot: "C:/workspace" },
  ])
  await call("start", conversation("x", ["x"]))
  let state = await until((current) => current.adoption === "available" && current.sessions.length > 0, "w1's shells")
  assert.deepEqual(state.sessions, ["h2", "h3"], "its own and an untagged one on its folder, never the other project's")

  await call("open")
  state = await until((current) => current.calls.some((entry) => entry[0] === "start"), "a new shell")
  const plan = state.calls.find((entry) => entry[0] === "plan")![1] as { workspaceId?: string }
  assert.equal(plan.workspaceId, "w1", "a new shell is opened in its project")

  await call("select", conversation("z", ["z"], "w2"))
  state = await until((current) => current.conversationKey === "w2\u0000z" && current.sessions.length > 0, "the other project's shells")
  assert.deepEqual(state.sessions, ["h1"], "the other project on the same folder sees only its own")
  assert.deepEqual(await call("adopt"), ["h1"], "asking again takes nothing of w1's, its new shell included")
  assert.deepEqual(closes(state), [])
  assert.deepEqual(pageErrors, [])
})

test("CLI sign-in still opens its shell in the Terminal, as the conversation on screen's", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("start", conversation("x", ["x", "y"]))
  await until((state) => state.adoption === "available", "the host's shells to be asked for")
  assert.equal(await call<boolean>("signIn", "kimi", "& 'C:\\node.exe' 'C:\\npm\\kimi\\main.mjs' 'login'; exit $LASTEXITCODE"), true)
  let state = await until((current) => current.sessions.length === 1 && current.acceptsInput, "the sign-in shell")
  assert.equal(state.handled, true, "X's Terminal skips its own automatic shell")
  assert.equal((state.calls.find((entry) => entry[0] === "plan")![1] as { shell: string }).shell, "powershell")

  await call("select", conversation("y", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000y", "Y on screen")
  assert.deepEqual(state.sessions, [])
  assert.equal(state.handled, false, "Y's Terminal still opens a shell of its own")
  await call("select", conversation("x", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000x", "X again")
  assert.deepEqual(state.sessions, ["s1"])
  assert.equal(state.handled, true)
  assert.deepEqual(pageErrors, [])
})

test("a server started from the Browser gets its tab in the open Terminal of its conversation", async (t) => {
  const { pageErrors, call, until, conversation } = await mountHook(t)
  await call("start", conversation("x", ["x", "y"]))
  await until((state) => state.adoption === "available", "the host's shells to be asked for")
  await call("startServer", "w1", "x")
  let state = await until((current) => current.sessions.length === 1, "the server's shell as a tab")
  assert.deepEqual(state.sessions, ["s1"])
  await call("select", conversation("y", ["x", "y"]))
  state = await until((current) => current.conversationKey === "w1\u0000y", "Y on screen")
  assert.deepEqual(state.sessions, [], "and in no other conversation")
  assert.deepEqual(pageErrors, [])
})

test("a shell left open comes back at the next start, and the tabs do not grow with every start after it", async (t) => {
  let saved: Record<string, string> = {}
  const opened: string[] = []
  const shown: string[][] = []
  for (let start = 1; start <= 4; start += 1) {
    const { pageErrors, call, until, conversation } = await mountHook(t, saved)
    await call("earlier", opened)
    await call("start", conversation("x", ["x"]))
    await until((state) => state.adoption === "available", "the host's shells to be asked for")
    // The Terminal left open starts one shell by itself at every start.
    await call("open")
    const state = await until((current) => current.sessions.includes(`s${start}`) && current.acceptsInput, "this start's shell")
    shown.push(state.sessions)
    opened.push(`s${start}`)
    saved = await call<Record<string, string>>("saved")
    assert.deepEqual(pageErrors, [])
  }
  assert.deepEqual(shown, [["s1"], ["s1", "s2"], ["s2", "s3"], ["s3", "s4"]])
})

let hookBundle: Promise<string> | undefined
function buildHookBundle(): Promise<string> {
  return hookBundle ??= buildCodevalancheChromiumBundle({ entry: HARNESS_ENTRY })
}

/**
 * A fake desktop host: it plans, starts and keeps shells running until they
 * are closed, lists the running ones, and records what the hook asks of it.
 */
const HARNESS_ENTRY = `
  globalThis.process.env.NODE_ENV = "development";
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { useCodevalancheStudioPtySessions } = require("@/app/studio/_components/useCodevalancheStudioPtySessions");
  const broker = require("@/app/studio/_components/codevalancheStudioCliSignInTerminal");
  const launch = require("@/app/studio/_components/codevalancheStudioLaunchServers");


  const calls = [];
  const writes = [];
  const live = new Map();
  let ended = [];
  let listener = null;
  let nextSession = 1;
  const owner = { kind: "user", seam: "user_terminal_ui", agentId: null, agentLabel: null, agentRunId: null };
  const record = (sessionId, workspaceRoot, workspaceId) => ({
    sessionId, owner, shell: "powershell", cwd: workspaceRoot || "C:/workspace", workspaceRoot, pid: 4000 + live.size + 1,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    startedAt: "2026-10-14T18:00:00.000Z",
  });
  // The project each planned shell was opened in, as the host keeps it.
  const plannedProject = new Map();
  globalThis.codevalancheDesktop = {
    platform: "win32",
    pty: {
      async plan(request) {
        calls.push(["plan", request]);
        const sessionId = "s" + nextSession++;
        plannedProject.set(sessionId, request.workspaceId ?? null);
        return {
          ok: true,
          sessionId,
          plan: { workspaceRoot: request.workspaceRoot, cwd: request.workspaceRoot, shell: request.shell ?? "powershell", risk: "allow", reason: null, owner },
        };
      },
      async start(request) {
        calls.push(["start", request]);
        live.set(request.sessionId, record(request.sessionId, "C:/workspace", plannedProject.get(request.sessionId)));
        return { ok: true, sessionId: request.sessionId, pid: 4242, startedAt: "2026-10-14T18:00:00.000Z" };
      },
      async write(sessionId, data) { calls.push(["write", sessionId, data]); return { ok: true }; },
      async resize(sessionId, cols, rows) { calls.push(["resize", sessionId, cols, rows]); return { ok: true }; },
      async interrupt(sessionId) { calls.push(["interrupt", sessionId]); return { ok: true }; },
      async close(sessionId) { calls.push(["close", sessionId]); live.delete(sessionId); return { ok: true }; },
      async list() { return { ok: true, sessions: [...live.values()], ended }; },
      async replay() { return { ok: false }; },
      subscribe(fn) { listener = fn; return () => { listener = null; }; },
    },
  };
  broker.registerCodevalancheStudioCliSignInTerminalHost(() => {});

  let controller = null;
  let setConversation = null;
  let setMounted = null;
  let mounted = false;
  function Terminal({ conversation }) {
    controller = useCodevalancheStudioPtySessions({ workspaceRoot: "C:/workspace", conversation, acceptsCliSignIn: true });
    return null;
  }
  function App({ initial }) {
    const [conversation, select] = React.useState(initial);
    const [shown, show] = React.useState(true);
    setConversation = select;
    setMounted = show;
    mounted = shown;
    if (!shown) controller = null;
    return shown ? React.createElement(Terminal, { conversation }) : null;
  }

  globalThis.__terminalShells = {
    start(conversation) { createRoot(document.getElementById("root")).render(React.createElement(App, { initial: conversation })); },
    select(conversation) { setConversation(conversation); },
    unmount() { setMounted(false); },
    mount() { setMounted(true); },
    seed(records) { for (const entry of records) live.set(entry.sessionId, record(entry.sessionId, entry.workspaceRoot, entry.workspaceId)); },
    // A new start: the host lists what earlier runs left open as ended, and its ids go on.
    earlier(ids) {
      ended = ids.map((id) => ({ ...record(id, "C:/workspace", "w1"), endedAt: "2026-10-14T19:00:00.000Z", exitCode: null, closedByUser: false }));
      nextSession = ids.length + 1;
    },
    saved() { return globalThis.localStorage.dump(); },
    open() { void controller.openSession(); },
    type(data) { controller.sendInput(data); },
    close(sessionId) { void controller.closeTab(sessionId); },
    watch(sessionId) { controller.registerWriter(sessionId, (chunk) => writes.push([sessionId, chunk])); },
    emit(event) { listener?.(event); },
    async adopt() { const directory = await controller.adoptHostSessions(); return directory ? directory.live.map((entry) => entry.sessionId) : null; },
    startServer(workspaceId, conversationId) {
      const command = require("@/app/studio/_components/codevalancheStudioLaunchCommand").readCodevalancheStudioLaunchCommand({ runtimeExecutable: "npm" }, 4003);
      return launch.startCodevalancheStudioLaunchServer({ bridge: globalThis.codevalancheDesktop.pty, workspaceId, workspaceRoot: "C:/workspace", conversationId, port: 4003, command });
    },
    signIn(cliId, command) { return broker.requestCodevalancheStudioCliSignInTerminal({ cliId, command, fallback: () => {} }); },
    read() {
      return {
        ready: controller !== null || !mounted,
        mounted,
        calls,
        writes,
        sessions: (controller?.sessions || []).map((session) => session.sessionId),
        activeSessionId: controller?.activeSessionId ?? null,
        acceptsInput: controller?.acceptsInput === true,
        handled: controller?.cliSignInHandled === true,
        conversationKey: controller?.conversationKey ?? null,
        adoption: controller?.initialAdoption.status ?? "unmounted",
        liveWorkspaceSession: controller?.initialAdoption.liveWorkspaceSession === true,
      };
    },
  };
`
