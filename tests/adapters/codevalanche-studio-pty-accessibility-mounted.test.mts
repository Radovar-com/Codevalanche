import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const COMPONENT_PATH = path.join(process.cwd(), "app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx")
const PTY_CLIENT_PATH = path.join(process.cwd(), "lib/desktop/codevalancheDesktopPtyClient.ts")
/**
 * COMPILED IN, not stubbed. The Ctrl+C mapping is pure, has no imports of
 * its own, and is the reason the surface installs a key handler at all — a
 * stub here would let the mapping rot while this fixture stayed green.
 */
const KEYMAP_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioPtyInterruptKeymap.ts")
/** Compiled in too: how the ⋮ menu's choices become xterm options is pure and type-only in its imports. */
const DISPLAY_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioTerminalDisplay.ts")
/**
 * Compiled in too: the surface words the status line beside the terminal (paused, gap, could not resume)
 * through `describeCodevalancheStudioPtyOutputNotice`, so the notices module is a value import now,
 * pure and type-only in its own imports.
 */
const NOTICES_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioPtyNotices.ts")
/** Compiled in: Ctrl+F's find row and its matching, so the mounted case below proves the real search. */
const FIND_BAR_PATH = path.join(process.cwd(), "app/studio/_components/CodevalancheStudioTerminalFindBar.tsx")
const FIND_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioTerminalFind.ts")

test("mounted PTY exposes complete tab semantics, roving focus, and announced terminal state", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForFunction(() => typeof globalThis.__ptyAccessibilityHarness?.read === "function")
  assert.deepEqual(pageErrors, [], "the mounted fixture must load before PTY semantics are asserted")
  await page.waitForSelector('[role="tablist"]')

  const read = () => page.evaluate(() => globalThis.__ptyAccessibilityHarness.read())
  assert.deepEqual(await read(), {
    selected: "one",
    focused: "",
    tabs: [
      { id: "one", selected: "true", tabIndex: 0, controls: "codevalanche-pty-panel-one" },
      { id: "two", selected: "false", tabIndex: -1, controls: "codevalanche-pty-panel-two" },
    ],
    panel: { id: "codevalanche-pty-panel-one", labelledBy: "codevalanche-pty-tab-one" },
    viewportName: "Terminal session One",
    closeNames: ["Close One", "Close Two"],
    // The shell notice names the unavailable preference, the shell used instead, and its Retry action.
    statuses: ["Preferred shell unavailable Git Bash → PowerShellRetry", "Starting…"],
    alert: "Codevalanche couldn't start the terminal. Try again.",
  })
  // "Add to chat" sits in the terminal's ⋮ menu (owner, 12 Oct 2026: the
  // header carries "Terminal", "+", ⋮, expand and × and nothing else).
  await page.click('[data-testid="codevalanche-studio-pty-more"]')
  await page.getByRole("menu").waitFor()
  assert.equal(await page.locator('[data-testid="codevalanche-studio-pty-add-to-chat"]').count(), 0, "without a text selection the unavailable action is omitted")
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => document.querySelector('[data-testid="codevalanche-studio-pty-add-to-chat"]') === null)
  // The closed menu hands focus back to ⋮; wait for that, or it can land after
  // the tab is focused below and take the roving focus away from it.
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "codevalanche-studio-pty-more")

  await page.focus('[data-session-id="one"]')
  await page.keyboard.press("ArrowRight")
  await page.waitForFunction(() => globalThis.__activePtySession === "two")
  assert.equal((await read()).selected, "two")
  assert.equal((await read()).focused, "two")

  await page.keyboard.press("ArrowLeft")
  await page.waitForFunction(() => globalThis.__activePtySession === "one")
  assert.equal((await read()).selected, "one")
  assert.equal((await read()).focused, "one")


  // The Ctrl+C mapping, asserted where it is actually installed rather than
  // only where it is defined: the surface hands xterm a key handler, and a
  // selection-less Ctrl+C must reach the typed `interrupt` AND be consumed,
  // so xterm does not also send its own 0x03 as an untyped write.
  const ctrlC = await page.evaluate(() => {
    const handler = globalThis.__ptyKeyHandler
    if (typeof handler !== "function") return { installed: false }
    const before = globalThis.__ptyInterrupts || 0
    const chord = { key: "c", ctrlKey: true, altKey: false, metaKey: false, shiftKey: false }
    const consumed = handler({ ...chord, type: "keydown" })
    const interrupts = (globalThis.__ptyInterrupts || 0) - before
    // A key that is not ours must reach xterm untouched.
    const passthrough = handler({ ...chord, key: "v", type: "keydown" })
    return { installed: true, consumed, interrupts, passthrough }
  })
  assert.deepEqual(ctrlC, { installed: true, consumed: false, interrupts: 1, passthrough: true })

  // Ctrl+Shift+C writes xterm's own selection. The page has no selection of its
  // own, and Linux's web view then refuses the document's copy command.
  const copied = await page.evaluate(async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text) } } })
    document.execCommand = () => false
    globalThis.__ptySelectionText = "npm run build"
    const consumed = globalThis.__ptyKeyHandler({ key: "C", ctrlKey: true, altKey: false, metaKey: false, shiftKey: true, type: "keydown", preventDefault() {} })
    globalThis.__ptySelectionText = ""
    return { consumed, written }
  })
  assert.deepEqual(copied, { consumed: false, written: ["npm run build"] })
})

test("terminal Ctrl+F keeps focus away from desktop chat search, finds text, and returns focus on Escape", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[role="tablist"]')
  await page.evaluate(() => {
    globalThis.__ptyRows = [
      { text: "npm test" }, { text: "Error: first" }, { text: "ok 2" },
      // "err" + "or" split by the terminal's width: still one word.
      { text: "second err" }, { text: "or here", wrapped: true }, { text: "$ " },
    ]
  })
  assert.equal(await page.locator('[data-testid="codevalanche-studio-pty-find"]').count(), 0, "closed until asked for")

  const menuActions = () => page.evaluate(() => globalThis.__ptyDesktopMenuActions)
  await page.getByTestId("codevalanche-studio-pty-more").focus()
  await page.keyboard.press("Control+f")
  assert.deepEqual(await menuActions(), ["find"], "outside the terminal the Windows desktop shortcut opens chat search")

  await page.getByRole("textbox", { name: "Terminal input" }).focus()
  await page.keyboard.press("Control+f")
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "codevalanche-studio-pty-find-input")
  assert.deepEqual(await menuActions(), ["find"], "terminal Ctrl+F must not also open desktop chat search")

  const count = () => page.locator('[data-testid="codevalanche-studio-pty-find-count"]').textContent()
  const selected = () => page.evaluate(() => globalThis.__ptySelected)
  await page.keyboard.type("ERROR")
  assert.equal(await count(), "2 of 2", "case ignored, the most recent match first")
  assert.deepEqual(await selected(), { col: 7, row: 3, length: 5 })
  await page.keyboard.press("Enter")
  assert.equal(await count(), "1 of 2", "Enter goes up to older output")
  assert.deepEqual(await selected(), { col: 0, row: 1, length: 5 })
  await page.keyboard.press("Shift+Enter")
  assert.equal(await count(), "2 of 2")
  await page.keyboard.type("x")
  assert.equal(await count(), "No results")
  assert.equal(await selected(), null)

  const focusedBefore = await page.evaluate(() => globalThis.__ptyTerminalFocused || 0)
  await page.keyboard.press("Escape")
  await page.waitForFunction(() => !document.querySelector('[data-testid="codevalanche-studio-pty-find"]'))
  assert.equal(await page.evaluate(() => globalThis.__ptyTerminalFocused || 0), focusedBefore + 1, "the keyboard goes back to the shell")
  assert.deepEqual(pageErrors, [])
})

test("the terminal waits for adoption, avoids in-flight duplicates, and retries on a later open", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[data-testid="codevalanche-studio-pty-surface"]')

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat())
  await page.waitForFunction(() => document.querySelector('[data-testid="codevalanche-studio-pty-add-to-chat"]') === null)
  assert.equal(await page.locator('[data-testid="codevalanche-studio-pty-viewport"]').count(), 1)
  assert.equal(await page.evaluate(() => globalThis.__ptyOpenCount || 0), 0, "auto-open waits for host adoption")

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.finishAdoption(true))
  assert.equal(await page.evaluate(() => globalThis.__ptyOpenCount || 0), 0, "an existing workspace shell is reused")
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.finishAdoption(false, false))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(true))
  await page.waitForFunction(() => globalThis.__ptyOpenCount === 1, null, { timeout: 1_500 })
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat())
  assert.equal(await page.evaluate(() => globalThis.__ptyOpenCount), 1, "rerender does not open another shell")

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.unmountSurface())
  await page.waitForFunction(() => document.querySelector('[data-testid="codevalanche-studio-pty-surface"]') === null)
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat())
  await page.waitForSelector('[data-testid="codevalanche-studio-pty-surface"]')
  assert.equal(await page.evaluate(() => globalThis.__ptyOpenCount), 1, "remount does not duplicate an in-flight launch")

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.settleOpen())
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(false))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(true))
  await page.waitForFunction(() => globalThis.__ptyOpenCount === 2, null, { timeout: 1_500 })
  assert.deepEqual(pageErrors, [])
})

test("rejected automatic PTY launch is handled and can be retried", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[data-testid="codevalanche-studio-pty-surface"]')

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat())
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.finishAdoption(false))
  await page.waitForFunction(() => globalThis.__ptyOpenCount === 1, null, { timeout: 1_500 })
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.rejectOpen())
  await page.waitForFunction(() => document.querySelector('[role="alert"]')?.textContent?.includes("couldn't start"))
  assert.equal(
    await page.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim()),
    "Codevalanche couldn't start the terminal. Try again.",
  )
  assert.deepEqual(pageErrors, [], "a native bridge rejection must not become an unhandled browser error")

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(false))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(true))
  await page.waitForFunction(() => globalThis.__ptyOpenCount === 2, null, { timeout: 1_500 })
})

test("the terminal refuses auto-open when host session inventory is unavailable", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[data-testid="codevalanche-studio-pty-surface"]')

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.setHostUnavailable(true))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat())
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.finishAdoption(false, true, "unavailable"))
  await page.waitForFunction(() => globalThis.__ptyHostListCount === 1, null, { timeout: 1_500 })
  assert.equal(await page.evaluate(() => globalThis.__ptyLastDirectory?.unavailable), true)
  assert.equal(await page.evaluate(() => globalThis.__ptyOpenCount || 0), 0)
  assert.equal(await page.evaluate(() => globalThis.__ptyPlanCalls || 0), 0)
  assert.equal(await page.evaluate(() => globalThis.__ptyStartCalls || 0), 0)
  assert.deepEqual(pageErrors, [])

  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(false))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.setHostUnavailable(false))
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(true))
  await page.waitForFunction(() => globalThis.__ptyOpenCount === 1, null, { timeout: 1_500 })
  assert.equal(await page.evaluate(() => globalThis.__ptyLastDirectory?.unavailable), false)
  assert.equal(await page.evaluate(() => globalThis.__ptyPlanCalls), 1)
  assert.equal(await page.evaluate(() => globalThis.__ptyStartCalls), 1)
})

// Q82 (lot D, D5): 0.2.7820 printed `codevalanche_pty_invalid_input` in red
// where a sentence belonged. The sentence is the alert; the code is only under
// Details, and a notice without a code has no Details at all.
test("a terminal error uses translated advice without diagnostic codes or disclosures", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[role="alert"]')

  const read = () => page.evaluate(() => ({
    alert: document.querySelector('[role="alert"]')?.textContent?.trim() ?? "",
    summary: document.querySelector('[data-testid="codevalanche-studio-pty-error-details"] summary')?.textContent?.trim() ?? "",
    details: document.querySelector('[data-testid="codevalanche-studio-pty-error-details"]')?.textContent ?? "",
  }))
  const shown = await read()
  assert.equal(shown.alert, "Codevalanche couldn't start the terminal. Try again.")
  assert.doesNotMatch(shown.alert, /codevalanche_pty|_/u, "a code leaked into the sentence")
  assert.equal(shown.summary, "")
  assert.equal(shown.details, "")
  assert.doesNotMatch(await page.locator("body").innerText(), /codevalanche_pty_invalid_input|pty_open_failed/u)
  assert.equal(await page.locator("details,summary").count(),0)
  assert.deepEqual(pageErrors, [])
})

// Q82 (lot D, D5): a tab mounted for a shell that is still starting asked the
// host for a replay, was answered "unknown session", and printed "this terminal
// session is no longer running" at the top of a terminal about to start.
test("a shell still starting is replayed only once it runs, and only once", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForSelector('[role="tablist"]')
  const replays = () => page.evaluate(() => [...globalThis.__ptyReplays])

  assert.deepEqual(await replays(), [], "a starting shell has nothing to replay")
  await page.focus('[data-session-id="one"]')
  await page.keyboard.press("ArrowRight")
  await page.waitForFunction(() => globalThis.__activePtySession === "two")
  assert.deepEqual(await replays(), ["two"], "a running shell is replayed when its terminal mounts")
  await page.keyboard.press("ArrowLeft")
  await page.waitForFunction(() => globalThis.__activePtySession === "one")
  assert.deepEqual(await replays(), ["two"])

  await page.evaluate(() => { globalThis.__ptyResizes = [] })
  await page.evaluate(() => globalThis.__setPtySessionStatus("one", "running"))
  await page.waitForFunction(() => globalThis.__ptyReplays.length === 2)
  assert.deepEqual(await replays(), ["two", "one"], "the shell that started is replayed now")
  assert.deepEqual(
    await page.evaluate(() => globalThis.__ptyResizes),
    ["80x24"],
    "the shell that started learns the size it is shown at",
  )
  await page.evaluate(() => globalThis.__ptyAccessibilityHarness.showWithoutChat(false))
  await page.waitForFunction(() => (globalThis as any).__ptyRenderedAutoOpen === false)
  assert.deepEqual(await replays(), ["two", "one"], "a re-render does not replay again")
  assert.deepEqual(pageErrors, [])
})

async function buildBrowserBundle(): Promise<string> {
  const [component, keymap, ptyClient, display, notices, findBar, find] = await Promise.all([
    compile(COMPONENT_PATH),
    compile(KEYMAP_PATH),
    compile(PTY_CLIENT_PATH),
    compile(DISPLAY_PATH),
    compile(NOTICES_PATH),
    compile(FIND_BAR_PATH),
    compile(FIND_PATH),
  ])
  const modules: Record<string, string> = {
    component,
    "pty-client-real": ptyClient,
    "./codevalancheDesktopPtyOutputBuffer.ts": "",
    "./codevalancheDesktopPtyReplayCursor.cjs": "",
    "./codevalancheStudioPtyInterruptKeymap": keymap,
    "./codevalancheStudioTerminalDisplay": display,
    "./codevalancheStudioPtyNotices": notices,
    "./CodevalancheStudioTerminalDisplayMenu": 'module.exports = require("@/app/studio/_components/CodevalancheStudioTerminalDisplayMenu")',
    "./CodevalancheStudioTerminalFindBar": findBar,
    "./codevalancheStudioTerminalFind": find,
    "@xterm/addon-fit": `
      exports.FitAddon = class { fit() {} };
    `,
    "@xterm/xterm": `
      exports.Terminal = class {
        constructor() { this.cols = 80; this.rows = 24; this.options = {}; this.unicode = { activeVersion: "6", register() {} }; }
        loadAddon() {}
        open(host) {
          this.textarea = document.createElement("textarea");
          this.textarea.setAttribute("aria-label", "Terminal input");
          host.append(this.textarea);
        }
        attachCustomKeyEventHandler(handler) {
          globalThis.__ptyKeyHandler = handler;
          this.textarea.addEventListener("keydown", handler);
        }
        attachCustomWheelEventHandler() {}
        onData() { return { dispose() {} }; }
        onSelectionChange() { return { dispose() {} }; }
        hasSelection() { return Boolean(globalThis.__ptySelectionText); }
        getSelectionPosition() { return null; }
        getSelection() { return globalThis.__ptySelectionText || ""; }
        write() {}
        // The output Ctrl+F searches: rows set by the test, wrapped rows marked.
        get buffer() {
          const rows = globalThis.__ptyRows || [];
          return { active: { length: rows.length, getLine: (i) => rows[i] && { isWrapped: Boolean(rows[i].wrapped), translateToString: () => rows[i].text } } };
        }
        select(col, row, length) { globalThis.__ptySelected = { col, row, length }; }
        scrollToLine(line) { globalThis.__ptyScrolledTo = line; }
        focus() {
          this.textarea?.focus();
          globalThis.__ptyTerminalFocused = (globalThis.__ptyTerminalFocused || 0) + 1;
        }
        clearSelection() { globalThis.__ptySelected = null; }
        refresh() {}
        dispose() {}
      };
    `,
    "@xterm/xterm/css/xterm.css": "",
    "lucide-react": `
      const React = require("react");
      const Icon = (props) => React.createElement("span", { ...props, "aria-hidden": "true" });
      // The ⋮ menu's submenus, checkboxes and radios draw a chevron, a check and a dot.
      for (const name of ["MoreVertical", "MessageSquarePlus", "Terminal", "History", "Plus", "X", "Search", "ChevronUp", "ChevronDown", "ChevronRightIcon", "CheckIcon", "CircleIcon", "CircleAlert", "CircleCheck", "Info", "TriangleAlert"]) exports[name] = Icon;
    `,
    "@/lib/desktop/chat/codevalancheDesktopPtyChatSelection": `
      exports.buildCodevalancheDesktopPtyChatSelection = () => null;
      exports.formatCodevalancheDesktopPtySessionIdentity = (session) => session.title;
    `,
    // One stable appearance, as the real runtime's is between edits: a fresh
    // object per render would re-run the repaint effect (and its resize) on
    // every render and hide what the Q82 case counts.
    "@/lib/ui/codevalancheAppearanceRuntime.ts":
      "const APPEARANCE = { state: {}, variant: 'light' }; exports.useCodevalancheAppearance = () => APPEARANCE;",
    "@/lib/ui/codevalanche-terminal-appearance.ts":
      "exports.resolveCodevalancheTerminalAppearance = () => ({ fontFamily: 'monospace', fontSize: 13, cursorStyle: 'block', cursorInactiveStyle: 'outline', cursorWidth: 1, theme: { background: '#ffffff' } });",
    "@/lib/ui/codevalanche-terminal-font-settle.ts":
      "exports.waitForCodevalancheTerminalFontReady = async () => {};",
    "./useCodevalancheStudioPtySessions": `
      const React = require("react");
      const { resolveCodevalancheDesktopPtyDirectory } = require("pty-client-real");
      exports.areCodevalancheStudioPtyWorkspaceRootsEqual = (left, right) => Boolean(left && right && left.toLowerCase() === right.toLowerCase());
      globalThis.__ptyInitialAdoption = { workspaceRoot: "C:/workspace", status: "pending", liveWorkspaceSession: false };
      globalThis.__ptyReplays = [];
      globalThis.__ptyResizes = [];
      const initialSessions = [
        { sessionId: "one", title: "One", cwd: "C:/one", status: "starting", exitCode: null, owner: {} },
        { sessionId: "two", title: "Two", cwd: "C:/two", status: "running", exitCode: null, owner: {} },
      ];
      // Stable across renders, as the real hook's useCallback handlers are: the
      // surface keys its terminal effects on them (Q82 counts replays).
      const registerWriter = () => {};
      const beginSessionAttachment = () => {};
      const sendInput = () => {};
      const sendResize = (cols, rows) => { globalThis.__ptyResizes.push(cols + "x" + rows); };
      const reattachSession = async (sessionId) => { globalThis.__ptyReplays.push(sessionId); };
      const interrupt = () => { globalThis.__ptyInterrupts = (globalThis.__ptyInterrupts || 0) + 1; };
      exports.useCodevalancheStudioPtySessions = () => {
        const [activeSessionId, setActiveSessionId] = React.useState("one");
        const [sessions, setSessions] = React.useState(initialSessions);
        const [openError, setOpenError] = React.useState(null);
        globalThis.__activePtySession = activeSessionId;
        globalThis.__setPtySessionStatus = (sessionId, status) => setSessions((current) =>
          current.map((session) => session.sessionId === sessionId ? { ...session, status } : session));
        return {
          sessions,
          initialAdoption: globalThis.__ptyInitialAdoption,
          activeSessionId,
          activeSession: sessions.find((session) => session.sessionId === activeSessionId),
          acceptsInput: false,
          activateTab(id) { setActiveSessionId(id); },
          closeTab: async () => {}, openSession: () => {
            globalThis.__ptyOpenCount = (globalThis.__ptyOpenCount || 0) + 1;
            globalThis.__ptyPlanCalls = (globalThis.__ptyPlanCalls || 0) + 1;
            globalThis.__ptyStartCalls = (globalThis.__ptyStartCalls || 0) + 1;
            return new Promise((resolve, reject) => {
              globalThis.__resolvePtyOpen = resolve;
              globalThis.__rejectPtyOpen = reject;
            });
          },
          // Notices are sentence keys plus a code for Details (Q82), as the hook makes them.
          reportOpenError() { setOpenError({ key: "studio.terminal.error.couldNotStart", code: "pty_open_failed" }); },
          cliSignInHandled: false,
          conversationKey: null,
          error: openError || { key: "studio.terminal.error.couldNotStart", code: "codevalanche_pty_invalid_input" },
          adoptHostSessions: async () => {
            globalThis.__ptyHostListCount = (globalThis.__ptyHostListCount || 0) + 1;
            const response = globalThis.__ptyHostUnavailable
              ? { ok: false, error: "host_inventory_refused" }
              : {
                  ok: true,
                  sessions: globalThis.__ptyInitialAdoption.liveWorkspaceSession
                    ? [{ sessionId: "existing", workspaceRoot: "C:/workspace" }]
                    : [],
                  ended: [],
                };
            globalThis.__ptyLastDirectory = resolveCodevalancheDesktopPtyDirectory(response);
            return globalThis.__ptyLastDirectory;
          },
          registerWriter, beginSessionAttachment, sendInput, sendResize, reattachSession, interrupt,
          flushSession() {},
        };
      };
    `,
    "./useCodevalancheDesktopTerminalPreferences": `
      const DISPLAY = { cursorStyle: "bar", cursorBlink: true, copyOnSelect: false, scrollbackLines: 10000 };
      exports.useCodevalancheDesktopTerminalPreferences = () => ({
        shell: { shell: "powershell", reason: "preference_not_detected", unavailablePreference: "git-bash" },
        // R2-6: the auto-open waits for the saved preference; the fixture has read it.
        ready: true,
        display: DISPLAY,
        updateDisplay() {},
        displaySaveFailed: false,
      });
    `,
    "@/lib/localization/codevalancheStudioLocalization.ts": `
      const COPY = {
        "studio.remaining.terminalSessions": "Terminal sessions",
        "studio.remaining.starting": "Starting…",
        "studio.remaining.scripts.running": "Running",
        "studio.terminal.shellUnavailable": "Preferred shell unavailable",
        "studio.core.retry": "Retry",
        "studio.terminal.closeSession": "Close {session}",
        "studio.terminal.viewportLabel": "Terminal session {session}",
        "studio.terminal.error.couldNotStart": "Codevalanche couldn't start the terminal. Try again.",
        "studio.terminal.error.details": "Details",
        "studio.terminal.sessionOrdinal": "{shell} {index}",
        "studio.core.terminalMoreActions": "More terminal actions",
        "studio.terminal.find.label": "Find in terminal",
        "studio.terminal.find.previous": "Previous match",
        "studio.terminal.find.next": "Next match",
        "studio.terminal.find.close": "Close find",
        "studio.terminal.find.count": "{current} of {total}",
        "studio.terminal.find.none": "No results",
      };
      const t = (key, values) => {
        let text = COPY[key] || key;
        for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
        return text;
      };
      exports.useCodevalancheStudioLocalization = () => ({ translator: { locale: "en", t }, t });
      exports.translateCodevalancheStudio = t;
      exports.formatCodevalancheStudioDateTime = (value) => String(value);
      exports.formatCodevalancheStudioNumber = (value) => new Intl.NumberFormat("en-US").format(value);
    `,
    "@/lib/localization/codevalancheStudioLocalization": 'module.exports = require("@/lib/localization/codevalancheStudioLocalization.ts")',
    entry: compileEntry(),
  }
  // Keep the existing transport and emulator boundaries, but load actual shared
  // primitives and their package dependencies through the repository bundler.
  // A new import is resolved explicitly instead of silently rendering nothing.
  const framework = new Set(["react", "react/jsx-runtime", "react-dom", "react-dom/client", "scheduler", "entry"])
  const stubsBySpec = Object.fromEntries(Object.entries(modules).filter(([id]) => !framework.has(id)))
  return buildCodevalancheChromiumBundle({
    entry: 'require("entry-harness")',
    stubsBySpec: { ...stubsBySpec, "entry-harness": modules.entry! },
  })
}

async function compile(file: string): Promise<string> {
  return ts.transpileModule(await fs.readFile(file, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: file,
  }).outputText
}

function compileEntry(): string {
  return ts.transpileModule(`
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { CodevalancheStudioPtyTerminalSurface } from "component";
    import { useCodevalancheDesktopMenuKeyboard } from "@/app/studio/_components/useCodevalancheDesktopMenuKeyboard";
    import { EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP } from "@/lib/ui/keyboard-keymap.ts";

    window.codevalancheDesktop = { enabled: true, source: "tauri", platform: "windows" };
    globalThis.__ptyDesktopMenuActions = [];
    const menuActionRef = { current: (action) => globalThis.__ptyDesktopMenuActions.push(action) };
    function Harness(props) {
      React.useLayoutEffect(() => { globalThis.__ptyRenderedAutoOpen = props.autoOpen; });
      useCodevalancheDesktopMenuKeyboard({
        keymap: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, sidePanelOpen: true, paletteOpen: false, menuActionRef,
      });
      return React.createElement(CodevalancheStudioPtyTerminalSurface, props);
    }

    const root = createRoot(document.getElementById("root"));
    root.render(React.createElement(Harness, {
      workspaceRoot: "C:/workspace", onAddSelectionToChat() {},
    }));
    globalThis.__ptyAccessibilityHarness = {
      showWithoutChat(autoOpen = true) {
        root.render(React.createElement(Harness, { workspaceRoot: "C:/workspace", autoOpen }));
      },
      unmountSurface() { root.render(null); },
      settleOpen() { globalThis.__resolvePtyOpen?.(); },
      rejectOpen() { globalThis.__rejectPtyOpen?.(new Error("Native bridge failed")); },
      finishAdoption(liveWorkspaceSession, autoOpen = true, status = "available") {
        globalThis.__ptyInitialAdoption = { workspaceRoot: "C:/workspace", status, liveWorkspaceSession };
        this.showWithoutChat(autoOpen);
      },
      setHostUnavailable(unavailable) { globalThis.__ptyHostUnavailable = unavailable; },
      read() {
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const panel = document.querySelector('[role="tabpanel"]');
        const statuses = [...document.querySelectorAll('[role="status"]')].map((node) => node.textContent.trim());
        return {
          selected: tabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.dataset.sessionId || "",
          focused: document.activeElement?.dataset.sessionId || "",
          tabs: tabs.map((tab) => ({
            id: tab.dataset.sessionId,
            selected: tab.getAttribute("aria-selected"),
            tabIndex: tab.tabIndex,
            controls: tab.getAttribute("aria-controls"),
          })),
          panel: { id: panel?.id || "", labelledBy: panel?.getAttribute("aria-labelledby") || "" },
          viewportName: document.querySelector('[data-testid="codevalanche-studio-pty-viewport"]')?.getAttribute("aria-label") || "",
          closeNames: [...document.querySelectorAll('[data-testid="codevalanche-studio-pty-close"]')].map((node) => node.getAttribute("aria-label")),
          statuses,
          alert: document.querySelector('[role="alert"]')?.textContent.trim() || "",
        };
      },
    };
  `, {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: "pty-accessibility-entry.ts",
  }).outputText
}

declare global {
  var __activePtySession: string
  var __ptyReplays: string[]
  var __ptyRows: Array<{ text: string; wrapped?: boolean }>
  var __ptySelected: { col: number; row: number; length: number } | null
  var __ptyTerminalFocused: number
  var __ptyDesktopMenuActions: string[]
  var __ptyKeyHandler: (event: { type: string; key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }) => boolean
  var __ptyResizes: string[]
  var __setPtySessionStatus: (sessionId: string, status: string) => void
  var __ptyAccessibilityHarness: {
    showWithoutChat(autoOpen?: boolean): void
    unmountSurface(): void
    settleOpen(): void
    rejectOpen(): void
    finishAdoption(liveWorkspaceSession: boolean, autoOpen?: boolean, status?: "available" | "unavailable" | "failed"): void
    setHostUnavailable(unavailable: boolean): void
    read(): {
      selected: string
      focused: string
      tabs: Array<{ id: string; selected: string | null; tabIndex: number; controls: string | null }>
      panel: { id: string; labelledBy: string }
      viewportName: string
      closeNames: Array<string | null>
      statuses: string[]
      alert: string
    }
  }
}
