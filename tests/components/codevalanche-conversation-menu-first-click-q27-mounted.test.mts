/**
 * Q27 (QA night, 25 Sep 2026, installed 0.2.7811): "the conversation's '…'
 * menu: the first click showed an empty box that closed; the second click
 * worked."
 *
 * WHAT IT WAS, decided on the real component. The "…" menu
 * (CodevalancheConversationOptionsMenu) is unchanged since 0.2.7811; only the
 * shared DropdownMenu wrapper changed (QA3, Q31: non-modal by default). Mounted
 * here in Chromium with the REAL menu, the REAL Radix packages and the REAL
 * wrappers, the first click on "…" opens the full menu from a clean page, with
 * another menu and its submenu open, and with the Search palette open. It is
 * lost in exactly one situation: a MODAL menu is open somewhere else -- the owner had
 * just explored the composer's "+ ▸ Create" submenu (Q26) -- because a modal
 * Radix menu sets `pointer-events: none` on <body>. The first click then only
 * closes that other menu (the box that disappeared) and never reaches "…"; the
 * second click, with nothing open, works. That is Q31's mechanism, not a second
 * defect in the "…" menu, and the non-modal default already fixed it.
 *
 * Every case below clicks the real "…" trigger ONCE and requires the whole
 * menu -- every item, a real height -- still open after the click has
 * finished. The control keeps the retired modal default on the other menu, so
 * the mechanism stays proven rather than assumed.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"

import type { Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

// Lot D · D2 (Q86): "Open in new window" opened nothing (the app stayed one
// window), so it is withheld until a real second window exists.
const MENU_ITEMS = [
  "Pin chat",
  "Rename chat",
  "Mark as read",
  "Conversation background",
  "Open in Explorer",
  "Fork chat",
  "Copy chat link",
  // f51 v2 (c375d66ff4): the conversation exports, as a file and as Markdown.
  "Export conversation",
  "Export as Markdown",
  "Archive chat",
  "Delete chat",
]

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { CodevalancheConversationOptionsMenu } from "@/app/studio/_components/CodevalancheConversationOptionsMenu";
  import * as Menu from "@/components/ui/dropdown-menu";
  import * as Dialog from "@/components/ui/dialog";

  globalThis.__provenanceReads = 0;
  // Only the conversation's import provenance read counts; other reads (settings) are not the menu's.
  window.fetch = async (u) => {
    if (String(u).includes("/import/conversation")) globalThis.__provenanceReads += 1;
    return new Response(JSON.stringify({ ok: true, provenance: null }), { headers: { "content-type": "application/json" } });
  };
  const conversation = {
    id: "c1", workspaceId: "w1", title: "QA night", pinned: false, archived: false,
    createdAt: "2026-09-24T21:00:00.000Z", updatedAt: "2026-09-24T21:30:00.000Z",
    lastRunId: "run_1", lastActivityId: "act_1", readAt: null,
  };
  const workspace = { id: "w1", name: "qa-night-20260924", rootDir: "C:/qa/qa-night-20260924" };

  // The composer's "+" menu with its "Create" submenu open, as the owner left it (Q26).
  function PlusMenu({ modal }) {
    return (
      <Menu.DropdownMenu defaultOpen {...(modal === undefined ? {} : { modal })}>
        <Menu.DropdownMenuTrigger asChild>
          <button id="plus" style={{ position: "fixed", left: "24px", bottom: "40px" }}>+</button>
        </Menu.DropdownMenuTrigger>
        <Menu.DropdownMenuContent id="plus-menu" side="top" align="start">
          <Menu.DropdownMenuItem>Add photos & files</Menu.DropdownMenuItem>
          <Menu.DropdownMenuSub>
            <Menu.DropdownMenuSubTrigger>Create</Menu.DropdownMenuSubTrigger>
            <Menu.DropdownMenuSubContent id="plus-create">
              <Menu.DropdownMenuItem disabled>Presentation</Menu.DropdownMenuItem>
              <Menu.DropdownMenuItem disabled>Document</Menu.DropdownMenuItem>
            </Menu.DropdownMenuSubContent>
          </Menu.DropdownMenuSub>
        </Menu.DropdownMenuContent>
      </Menu.DropdownMenu>
    );
  }

  // The sidebar Search palette: a light-dismiss dialog (QA3, Q31).
  function SearchPalette() {
    return (
      <Dialog.Dialog defaultOpen modal={false}>
        <Dialog.DialogContent id="search" lightDismiss showCloseButton={false} style={{ width: "320px" }}>
          <Dialog.DialogTitle>Search</Dialog.DialogTitle>
          <Dialog.DialogDescription>Search chats</Dialog.DialogDescription>
          <input aria-label="Search chats" autoFocus />
        </Dialog.DialogContent>
      </Dialog.Dialog>
    );
  }

  function Header({ scenario }) {
    return (
      <>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", height: "40px", padding: "0 16px" }}>
          <h1 style={{ fontSize: "13px", margin: 0 }}>QA night</h1>
          <CodevalancheConversationOptionsMenu
            workspaceId="w1"
            workspace={workspace}
            conversations={[conversation]}
            conversation={conversation}
            isActive
            triggerLabel="Conversation options for QA night"
            align="start"
          />
        </div>
        {scenario === "plus-open" ? <PlusMenu /> : null}
        {scenario === "plus-open-modal" ? <PlusMenu modal /> : null}
        {scenario === "search-open" ? <SearchPalette /> : null}
      </>
    );
  }

  let root = null;
  globalThis.__mount = (scenario) => {
    if (root) root.unmount();
    document.body.style.pointerEvents = "";
    root = createRoot(document.getElementById("root"));
    root.render(<Header scenario={scenario} />);
  };
  globalThis.__ready = true;
`

async function openPage(t: TestContext): Promise<Page> {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "next/navigation": "exports.useRouter = () => ({ push() {}, refresh() {}, replace() {} });",
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "@/lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      // Network and OS actions this test is not about.
      "app/studio/_components/codevalancheStudioConversationData": `
        exports.buildStudioConversationHref = (w, c) => "/studio?workspaceId=" + w + "&conversationId=" + c;
        exports.buildWorkspaceConversationApiPath = (w, c) => "/api/codevalanche/workspaces/" + w + "/conversations/" + c;
        exports.mutateConversation = async () => ({});
      `,
      "app/studio/_components/codevalancheStudioFileExternalActions": `
        exports.revealCodevalancheStudioWorkspaceRoot = async () => ({ status: "opened" });
        exports.describeCodevalancheStudioWorkspaceRevealOutcome = () => null;
        exports.readCodevalancheStudioInstalledEditors = async () => null;
        exports.readCodevalancheStudioPreferredEditor = () => null;
        exports.rememberCodevalancheStudioPreferredEditor = () => {};
        exports.selectCodevalancheStudioOfferedEditors = () => ({ editors: [], primary: null });
      `,
    },
  })
  const { page } = await openCodevalancheChromiumBundle(t, script)
  return page
}

async function mount(page: Page, scenario: string) {
  await page.evaluate((name) => (globalThis as unknown as { __mount: (value: string) => void }).__mount(name), scenario)
  await page.waitForTimeout(120)
  if (scenario.startsWith("plus-open")) {
    // The owner's path into Q26: the pointer rests on "Create" and its submenu opens.
    const create = await page.locator("#plus-menu [data-slot=dropdown-menu-sub-trigger]").boundingBox()
    assert.ok(create, "the Create entry is on screen")
    await page.mouse.move(create.x + create.width / 2, create.y + create.height / 2)
    await page.waitForTimeout(200)
  }
}

/** One real click on "…": press, release, then wait out anything the click could still set off. */
async function clickEllipsisOnce(page: Page) {
  const box = await page.locator("[aria-label=\"Conversation options for QA night\"]").boundingBox()
  assert.ok(box, "the trigger is on screen")
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await page.waitForTimeout(350)
}

async function openEllipsisMenu(page: Page) {
  return page.evaluate(() => {
    const trigger = document.querySelector("[aria-label=\"Conversation options for QA night\"]")
    const menu = trigger ? document.getElementById(trigger.getAttribute("aria-controls") ?? "") : null
    return {
      expanded: trigger?.getAttribute("aria-expanded") ?? null,
      items: menu ? [...menu.querySelectorAll("[role=menuitem]")].map((item) => (item.textContent ?? "").trim()) : [],
      height: menu ? Math.round(menu.getBoundingClientRect().height) : 0,
      focusInside: Boolean(menu && menu.contains(document.activeElement)),
    }
  })
}

test("one click on the conversation's '…' opens the whole menu, and it stays open", async (t) => {
  const page = await openPage(t)
  await mount(page, "clean")
  await clickEllipsisOnce(page)
  const menu = await openEllipsisMenu(page)
  assert.equal(menu.expanded, "true")
  assert.deepEqual(menu.items, MENU_ITEMS, "every item is there on the first open: not an empty box")
  assert.ok(menu.height > 0, "the menu has a real height")
  assert.equal(menu.focusInside, true, "the keyboard is in the menu")
  assert.equal(await page.evaluate(() => (globalThis as unknown as { __provenanceReads: number }).__provenanceReads), 1, "the lazy import read runs once, on open")
  // Owner (14 Oct 2026): "Fork chat" wears the branch symbol, the same one "Fork from here" and a forked row use.
  assert.equal(
    await page.evaluate(() => [...document.querySelectorAll("[role=menuitem]")].find((item) => (item.textContent ?? "").trim() === "Fork chat")?.querySelector("svg")?.getAttribute("data-app-icon") ?? null),
    "GitBranch",
  )
})

test("both conversation menus (dropdown and right-click) draw 'Fork chat' with the branch symbol, not a folder", () => {
  const source = readFileSync(path.join(import.meta.dirname, "../../app/studio/_components/CodevalancheConversationOptionsMenu.tsx"), "utf8").replace(/\r\n/g, "\n")
  assert.equal(source.match(/<GitBranch className="size-\[var\(--cv-icon\)\]" \/>\n\s*\{studioT\("studio\.remaining\.forkChat"\)\}/g)?.length, 2)
  assert.doesNotMatch(source, /<Folder\b/)
})

test("with the composer's '+ ▸ Create' menu open, ONE click on '…' closes it and opens '…' (Q27 = Q31)", async (t) => {
  const page = await openPage(t)
  await mount(page, "plus-open")
  assert.equal(await page.evaluate(() => Boolean(document.getElementById("plus-create"))), true, "the submenu is open first")
  await clickEllipsisOnce(page)
  assert.equal(await page.evaluate(() => Boolean(document.getElementById("plus-menu"))), false, "the other menu closed")
  const menu = await openEllipsisMenu(page)
  assert.equal(menu.expanded, "true", "and the same click opened '…'")
  assert.deepEqual(menu.items, MENU_ITEMS)
  assert.ok(menu.height > 0)
})

test("with the Search palette open, ONE click on '…' opens it", async (t) => {
  const page = await openPage(t)
  await mount(page, "search-open")
  await clickEllipsisOnce(page)
  const menu = await openEllipsisMenu(page)
  assert.equal(menu.expanded, "true")
  assert.deepEqual(menu.items, MENU_ITEMS)
})

test("'Rename chat' chosen with the mouse opens the dialog with the keyboard in its field", async (t) => {
  const page = await openPage(t)
  await mount(page, "clean")
  // The menu fades out under the still pointer, as in the app.
  await page.addStyleTag({ content: "@keyframes menu-out{to{opacity:0}} [role=menu][data-state=closed]{animation:menu-out 200ms}" })
  await clickEllipsisOnce(page)
  const rename = await page.getByRole("menuitem", { name: "Rename chat" }).boundingBox()
  assert.ok(rename)
  await page.mouse.move(rename.x + 20, rename.y + rename.height / 2)
  await page.mouse.click(rename.x + 20, rename.y + rename.height / 2)
  await page.locator("[role=menu][data-state=closed]").waitFor()
  await page.mouse.move(rename.x + 24, rename.y + rename.height / 2 + 1)
  await page.locator("[role=menu]").waitFor({ state: "detached" })
  await settled(page)
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName), "Rename conversation", "the closing menu took the focus")
  await page.keyboard.press("End")
  await page.keyboard.type(" 2")
  assert.equal(await page.getByRole("textbox", { name: "Rename conversation" }).inputValue(), "QA night 2")
})

test("control: under the retired modal default the same first click is spent closing the other menu", async (t) => {
  const page = await openPage(t)
  await mount(page, "plus-open-modal")
  assert.equal(await page.evaluate(() => Boolean(document.getElementById("plus-create"))), true, "the submenu is open first")
  assert.equal(await page.evaluate(() => document.body.style.pointerEvents), "none", "a modal menu blocks the page")
  await clickEllipsisOnce(page)
  assert.equal(await page.evaluate(() => Boolean(document.getElementById("plus-menu"))), false, "the click closed the other menu")
  assert.equal((await openEllipsisMenu(page)).expanded, "false", "RETIRED (0.2.7811): '…' did not hear the first click")
  await clickEllipsisOnce(page)
  const second = await openEllipsisMenu(page)
  assert.equal(second.expanded, "true", "the second click worked, exactly as the owner saw")
  assert.deepEqual(second.items, MENU_ITEMS)
})
