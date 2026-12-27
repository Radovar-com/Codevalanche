/**
 * NO GENERAL LOGIC IN THE CONVERSATION MENU (owner, 11 Oct 2026).
 *
 * A project made before 11 Oct 2026 still lists its old "General" row, id
 * `default`. It is an ordinary conversation now: its "…" menu and its
 * right-click menu offer Archive chat and Delete chat, enabled, exactly as for
 * any other row (they were disabled for `default`). Archiving it moves the
 * person to the next conversation, or to the empty project when none is left,
 * never to a "General".
 *
 * Mounted in Chromium with the REAL menu, the REAL Radix packages and the REAL
 * confirmation dialogs; only network and OS actions are stubbed.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import type { Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import {
    CodevalancheConversationOptionsMenu,
    CodevalancheConversationOptionsContextMenu,
  } from "@/app/studio/_components/CodevalancheConversationOptionsMenu";
  import * as ContextMenu from "@/components/ui/context-menu";

  globalThis.__pushes = [];
  globalThis.__mutations = [];
  globalThis.__deletes = [];
  window.fetch = async (url, init) => {
    if ((init?.method ?? "GET") === "DELETE") globalThis.__deletes.push(String(url));
    if (init?.method === "DELETE") return Response.json({ ok: true });
    return new Response(JSON.stringify({ ok: true, provenance: null }), { headers: { "content-type": "application/json" } });
  };
  const row = (id, title) => ({
    id, workspaceId: "w1", title, pinned: false, archived: false,
    createdAt: "2026-08-01T10:00:00.000Z", updatedAt: "2026-08-01T10:00:00.000Z",
    lastRunId: null, lastActivityId: null, readAt: "2026-08-01T10:00:00.000Z",
  });
  const general = row("default", "General");
  const workspace = { id: "w1", name: "legacy-project", rootDir: "C:/projects/legacy-project" };

  function App({ conversations }) {
    return (
      <>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", height: "40px", padding: "0 16px" }}>
          <h1 style={{ fontSize: "13px", margin: 0 }}>General</h1>
          <CodevalancheConversationOptionsMenu
            workspaceId="w1"
            workspace={workspace}
            conversations={conversations}
            conversation={general}
            isActive
            triggerLabel="Conversation options for General"
            align="start"
          />
        </div>
        <ContextMenu.Root>
          <ContextMenu.Trigger asChild>
            <div id="general-row" style={{ margin: "120px 16px 0", padding: "8px", width: "240px" }}>General</div>
          </ContextMenu.Trigger>
          <CodevalancheConversationOptionsContextMenu
            workspaceId="w1"
            workspace={workspace}
            conversations={conversations}
            conversation={general}
            isActive
          />
        </ContextMenu.Root>
      </>
    );
  }

  let root = null;
  globalThis.__mount = (withOther) => {
    if (root) root.unmount();
    document.body.style.pointerEvents = "";
    // e1f9aeb2f: archiving moves on only from the conversation that is open, so
    // the General row is the one on screen.
    window.history.replaceState({}, "", "/studio?workspaceId=w1&conversationId=default");
    root = createRoot(document.getElementById("root"));
    root.render(<App conversations={withOther ? [general, row("cwc_other", "Other")] : [general]} />);
  };
  globalThis.__ready = true;
`

async function openPage(t: TestContext): Promise<Page> {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "next/navigation": "exports.useRouter = () => ({ push(href) { globalThis.__pushes.push(href) }, refresh() {}, replace() {} });",
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "@/lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioConversationData": `
        exports.buildStudioConversationHref = (w, c) => "/studio?workspaceId=" + w + "&conversationId=" + c;
        exports.buildWorkspaceConversationApiPath = (w, c) => "/api/codevalanche/workspaces/" + w + "/conversations/" + c;
        exports.mutateConversation = async (input) => { globalThis.__mutations.push(input); return {}; };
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

async function mount(page: Page, withOther: boolean) {
  await page.evaluate((value) => (globalThis as unknown as { __mount: (value: boolean) => void }).__mount(value), withOther)
  await page.waitForTimeout(120)
}

type MenuItemState = { text: string; disabled: boolean }

async function readOpenMenuItems(page: Page): Promise<MenuItemState[]> {
  return page.evaluate(() => [...document.querySelectorAll("[role=menu] [role=menuitem]")].map((item) => ({
    text: (item.textContent ?? "").trim(),
    disabled: item.hasAttribute("data-disabled") || item.getAttribute("aria-disabled") === "true",
  })))
}

function assertArchiveAndDeleteEnabled(items: MenuItemState[], where: string) {
  for (const label of ["Archive chat", "Delete chat"]) {
    const item = items.find((entry) => entry.text === label)
    assert.ok(item, `${where}: "${label}" is offered for the General row (got ${items.map((entry) => entry.text).join(", ")})`)
    assert.equal(item.disabled, false, `${where}: "${label}" is enabled for the General row`)
  }
}

/** Choose an item from the open menu with the keyboard, as a keyboard user does (the menu may overflow the 700px page). */
async function choose(page: Page, label: string) {
  await page.getByRole("menuitem", { name: label }).focus()
  await page.keyboard.press("Enter")
}

async function openEllipsis(page: Page) {
  await page.getByRole("button", { name: "Conversation options for General" }).click()
  await page.getByRole("menuitem", { name: "Archive chat" }).waitFor()
}

test("the '…' menu of a row with id `default` offers Archive and Delete, enabled, and Archive asks then archives it", async (t) => {
  const page = await openPage(t)
  await mount(page, true)
  await openEllipsis(page)
  assertArchiveAndDeleteEnabled(await readOpenMenuItems(page), "'…' menu")

  await choose(page, "Archive chat")
  await page.getByTestId("archive-conversation-confirm-dialog").waitFor()
  await page.getByTestId("archive-conversation-confirm-dialog-confirm").click()
  await page.getByTestId("archive-conversation-confirm-dialog").waitFor({ state: "detached" })
  const mutations = await page.evaluate(() => (globalThis as unknown as { __mutations: unknown[] }).__mutations)
  assert.deepEqual(mutations, [{ workspaceId: "w1", conversationId: "default", body: { archived: true } }])
  assert.deepEqual(
    await page.evaluate(() => (globalThis as unknown as { __pushes: string[] }).__pushes),
    ["/studio?workspaceId=w1&conversationId=cwc_other"],
    "the next conversation opens",
  )
})

test("archiving the last row opens the empty project, never a General", async (t) => {
  const page = await openPage(t)
  await mount(page, false)
  await openEllipsis(page)
  await choose(page, "Archive chat")
  await page.getByTestId("archive-conversation-confirm-dialog-confirm").click()
  await page.getByTestId("archive-conversation-confirm-dialog").waitFor({ state: "detached" })
  assert.deepEqual(
    await page.evaluate(() => (globalThis as unknown as { __pushes: string[] }).__pushes),
    ["/studio?workspaceId=w1&conversationId=draft-new"],
  )
})

test("the '…' menu's Delete asks, then deletes the row with id `default`", async (t) => {
  const page = await openPage(t)
  await mount(page, true)
  await openEllipsis(page)
  await choose(page, "Delete chat")
  await page.getByTestId("delete-conversation-confirm-dialog").waitFor()
  await page.getByTestId("delete-conversation-confirm-dialog-confirm").click()
  await page.getByTestId("delete-conversation-confirm-dialog").waitFor({ state: "detached" })
  assert.deepEqual(
    await page.evaluate(() => (globalThis as unknown as { __deletes: string[] }).__deletes),
    ["/api/codevalanche/workspaces/w1/conversations/default"],
  )
})

test("the right-click menu of a row with id `default` offers Archive and Delete, enabled", async (t) => {
  const page = await openPage(t)
  await mount(page, true)
  await page.locator("#general-row").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Archive chat" }).waitFor()
  assertArchiveAndDeleteEnabled(await readOpenMenuItems(page), "right-click menu")
  await choose(page, "Delete chat")
  await page.getByTestId("delete-conversation-confirm-dialog").waitFor()
})
