/**
 * codevalanche-sidebar-tab-stop-mounted.test.mts
 *
 * The conversation sidebar's tab stop, PROVED BY RENDERING rather than by
 * arithmetic. Everything else this lane wrote about the roving tabindex is a
 * pure-function test or an AST check; this one mounts React in headless
 * Chromium, reads the tabindex attributes the browser actually put on the
 * rows, and presses a real Tab key.
 *
 * WHY IT EXISTS. Pass 1 of this lane shipped a regression that every pure test
 * it wrote agreed with: after "New task" the shell hands the sidebar
 * DRAFT_WORKSPACE_CONVERSATION_ID ("draft-new"), no row carries that id, and
 * every rendered row answered tabIndex -1 - the whole conversation list gone
 * from the tab sequence. A test that presses Tab would have caught it in one
 * assertion, so here it is.
 *
 * The harness mounts the sidebar's actual focus hook with reduced rows. The
 * AST suite checks that the real sidebar binds the returned handler and ref.
 * These cases check where real Tab and ArrowDown presses land in Chromium.
 *
 * WHAT THE TAB SEQUENCE REALLY COSTS. Two stops for the whole list, not one.
 * A row renders TWO controls - the conversation link and the row's
 * options-menu trigger - and CodevalancheStudioConversationRow.tsx:86,202,307
 * hands the trigger the SAME value it gives the link
 * (`triggerTabIndex={rowTabIndex}`), which
 * CodevalancheConversationOptionsMenu.tsx:312 applies as `tabIndex`. So the
 * roved row costs two Tab presses and the third leaves the list, however many
 * conversations are in it; what the roving tabindex buys is that the cost no
 * longer grows with the list. An earlier revision of this file rendered rows
 * as bare anchors and asserted that the SECOND Tab left the list: true of that
 * fixture, false on screen. The fixture below renders both controls.
 */

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import { CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE } from "../app/studio/_components/codevalancheStudioSidebarRovingFocus.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const runtimeRequire = createRequire(import.meta.url)
const ROVING_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioSidebarRovingFocus.ts")
const LOGICAL_ROWS_PATH = path.join(process.cwd(), "app/studio/_components/codevalancheStudioSidebarLogicalRows.ts")
const FOCUS_OWNER_PATH = path.join(process.cwd(), "app/studio/_components/useCodevalancheStudioSidebarRoving.ts")
const CONVERSATION_TYPES_PATH = path.join(process.cwd(), "lib/codevalanche/workspace/workspaceConversationTypes.ts")

type MountedSidebar = {
  tabIndexes: () => Array<{ id: string; tabIndex: string | null }>
  menuTabIndexes: () => Array<{ id: string; tabIndex: string | null }>
  renderCount: () => number
  activeRowId: () => string | null
  activeTestId: () => string | null
}

declare global {
  var __sidebarTabStopHarness: MountedSidebar
}

async function mount(selectedConversationId: string | null) {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle(selectedConversationId) })
  await page.waitForSelector("nav a")
  assert.deepEqual(pageErrors, [])
  return { browser, page }
}

test("mounted sidebar keeps exactly one tab stop while a new task is being drafted, and Tab lands on it", async () => {
  const { browser, page } = await mount(DRAFT_WORKSPACE_CONVERSATION_ID)
  try {
    // 1. The attributes the browser really put on the rows. This is the
    //    assertion that fails against pass 1's code: it read [-1, -1, -1].
    const tabIndexes = await page.evaluate(() => globalThis.__sidebarTabStopHarness.tabIndexes())
    assert.deepEqual(tabIndexes, [
      { id: "alpha", tabIndex: "0" },
      { id: "beta", tabIndex: "-1" },
      { id: "gamma", tabIndex: "-1" },
    ], "with the draft selected the list must still hold exactly one stop, on its first row")

    // 1b. And the row's options-menu trigger carries the row's own value, so
    //     the unroved rows contribute nothing at all - that is the defect the
    //     shared `rowTabIndex` fixed, and it is why the list costs two stops
    //     rather than two per conversation.
    assert.deepEqual(await page.evaluate(() => globalThis.__sidebarTabStopHarness.menuTabIndexes()), [
      { id: "alpha", tabIndex: "0" },
      { id: "beta", tabIndex: "-1" },
      { id: "gamma", tabIndex: "-1" },
    ], "each row's menu trigger must mirror its row's tab index")

    // 2. One real Tab press from the control before the list.
    await page.focus('[data-testid="before-list"]')
    await page.keyboard.press("Tab")
    assert.equal(
      await page.evaluate((attribute) => document.activeElement?.getAttribute(attribute) ?? null, CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE),
      "alpha",
      "Tab out of the control above the list must land inside the list",
    )

    // 3. The roved row's SECOND control - its options menu - is the next stop,
    //    and the third press leaves the list entirely. Two stops for the whole
    //    list, however long it is; before the roving tabindex it was two per
    //    conversation. (An earlier revision of this test asserted the second
    //    press left the list. That was true only because the fixture had no
    //    menu trigger; the shipped row has one, carrying the same tabIndex.)
    await page.keyboard.press("Tab")
    assert.equal(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.activeTestId()),
      "menu-alpha",
      "the second Tab must land on the roved row's own options menu",
    )
    await page.keyboard.press("Tab")
    assert.equal(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.activeTestId()),
      "after-list",
      "a third Tab must leave the list, not walk to the next conversation",
    )

    // 4. The dependency-less effect that reports the rendered row ids settles.
    //    It writes state after every render, and nothing in this repo had ever
    //    observed that it stops; a render loop here would grow this number
    //    without bound.
    const settled = await page.evaluate(() => globalThis.__sidebarTabStopHarness.renderCount())
    await page.waitForTimeout(250)
    assert.equal(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.renderCount()),
      settled,
      "the rendered-row-ids effect must stop re-rendering once the list is steady",
    )
    assert.ok(settled <= 4, `the mount should settle in a few renders, took ${settled}`)
  } finally {
    await browser.close()
  }
})

test("mounted sidebar puts the stop on the selected row when the selection is on screen", async () => {
  const { browser, page } = await mount("beta")
  try {
    assert.deepEqual(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.tabIndexes()),
      [
        { id: "alpha", tabIndex: "-1" },
        { id: "beta", tabIndex: "0" },
        { id: "gamma", tabIndex: "-1" },
      ],
    )

    await page.focus('[data-testid="before-list"]')
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => globalThis.__sidebarTabStopHarness.activeRowId()), "beta")

    // ArrowDown moves focus AND the stop, so Tab returns the user to where
    // they were rather than to the conversation they last opened.
    await page.keyboard.press("ArrowDown")
    assert.equal(await page.evaluate(() => globalThis.__sidebarTabStopHarness.activeRowId()), "gamma")
    assert.deepEqual(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.tabIndexes()),
      [
        { id: "alpha", tabIndex: "-1" },
        { id: "beta", tabIndex: "-1" },
        { id: "gamma", tabIndex: "0" },
      ],
    )
    assert.deepEqual(
      await page.evaluate(() => globalThis.__sidebarTabStopHarness.menuTabIndexes()),
      [
        { id: "alpha", tabIndex: "-1" },
        { id: "beta", tabIndex: "-1" },
        { id: "gamma", tabIndex: "0" },
      ],
      "the stop moves with the roved row for both of the row's controls",
    )
  } finally {
    await browser.close()
  }
})

async function buildBrowserBundle(selectedConversationId: string | null): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler, roving, logicalRows, focusOwner, conversationTypes] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
    compile(ROVING_PATH),
    compile(LOGICAL_ROWS_PATH),
    compile(FOCUS_OWNER_PATH),
    compile(CONVERSATION_TYPES_PATH),
  ])
  const modules: Record<string, string> = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    "./codevalancheStudioSidebarRovingFocus.ts": roving,
    "./codevalancheStudioSidebarLogicalRows.ts": logicalRows,
    "sidebar-focus-owner": focusOwner,
    "conversation-types": conversationTypes,
    entry: compileEntry(selectedConversationId),
  }
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected sidebar tab stop dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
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

function compileEntry(selectedConversationId: string | null): string {
  return ts.transpileModule(`
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE, CODEVALANCHE_SIDEBAR_ROW_SELECTOR } from "./codevalancheStudioSidebarRovingFocus.ts";
    import { useCodevalancheStudioSidebarRoving } from "sidebar-focus-owner";
    import { DRAFT_WORKSPACE_CONVERSATION_ID } from "conversation-types";

    const SELECTED = ${JSON.stringify(selectedConversationId)};
    const CONVERSATION_IDS = ["alpha", "beta", "gamma"];
    let renderCount = 0;

    function Sidebar() {
      const { sidebarNavRef, handleSidebarRovingKeyDown, resolveConversationRowTabIndex } = useCodevalancheStudioSidebarRoving(SELECTED);
      renderCount += 1;

      return React.createElement(
        "div",
        null,
        React.createElement("button", { type: "button", "data-testid": "before-list" }, "New task"),
        React.createElement(
          "nav",
          { ref: sidebarNavRef, onKeyDown: handleSidebarRovingKeyDown, "aria-label": "Conversations" },
          CONVERSATION_IDS.map((id) => {
            // One value for both of the row's controls, exactly as
            // CodevalancheStudioConversationRow.tsx:86 computes it once and
            // then passes to the link (:202) and to the options menu (:307).
            const rowTabIndex = resolveConversationRowTabIndex(id, id === SELECTED);
            return React.createElement(
              "div",
              { key: id },
              React.createElement("a", {
                href: "#" + id,
                "data-testid": "row-" + id,
                [CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE]: id,
                tabIndex: rowTabIndex,
              }, id),
              React.createElement("button", {
                type: "button",
                "data-testid": "menu-" + id,
                "data-sidebar-row-menu": id,
                "aria-label": "Conversation options for " + id,
                tabIndex: rowTabIndex,
              }, "..."),
            );
          }),
        ),
        React.createElement("button", { type: "button", "data-testid": "after-list" }, "Search"),
      );
    }

    createRoot(document.getElementById("root")).render(React.createElement(Sidebar));

    globalThis.__sidebarTabStopHarness = {
      tabIndexes: () => Array.from(document.querySelectorAll(CODEVALANCHE_SIDEBAR_ROW_SELECTOR)).map((element) => ({
        id: element.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE),
        tabIndex: element.getAttribute("tabindex"),
      })),
      menuTabIndexes: () => Array.from(document.querySelectorAll("[data-sidebar-row-menu]")).map((element) => ({
        id: element.getAttribute("data-sidebar-row-menu"),
        tabIndex: element.getAttribute("tabindex"),
      })),
      renderCount: () => renderCount,
      activeRowId: () => (document.activeElement
        ? document.activeElement.getAttribute(CODEVALANCHE_SIDEBAR_ROW_ATTRIBUTE)
        : null),
      activeTestId: () => (document.activeElement
        ? document.activeElement.getAttribute("data-testid")
        : null),
    };
    // The draft id is imported so this fixture fails loudly if the shell's
    // sentinel is ever renamed out from under the sidebar.
    globalThis.__sidebarDraftId = DRAFT_WORKSPACE_CONVERSATION_ID;
  `, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "sidebar-tab-stop-entry.ts",
  }).outputText
}
