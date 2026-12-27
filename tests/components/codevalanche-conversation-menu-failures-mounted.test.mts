/**
 * #208 (13 Oct 2026, in-app bug hunter): the conversation's "…" menu failed
 * silently. Rename had a `try/finally` and no `catch`, so a refused rename left
 * the dialog open with nothing said; Pin and "Mark as read" rolled their
 * optimistic state back and threw into nothing. And #191: when a failure was
 * said at all, it was the server's English, not the reader's sentence.
 *
 * The REAL menu, dialog, request helper and Radix packages, mounted in
 * Chromium with the Romanian Studio bundle. The server refuses (or never
 * answers) and the page must say so in Romanian: the sentence in a
 * `role="alert"`; the server's own words stay in the logs (41d820329).
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { chromium, type Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB,
  CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { CodevalancheConversationOptionsMenu } from "@/app/studio/_components/CodevalancheConversationOptionsMenu";
  import { bindStudioFeedbackToastListener } from "@/app/_components/studioFeedbackToast";
  // MENIURI-24n (M5): a failed pin or read mark is the app's error toast; this host draws it as the real one is announced.
  bindStudioFeedbackToastListener((toast) => { const node = document.createElement("div"); node.setAttribute("role", "alert"); node.dataset.toast = toast.kind; node.textContent = toast.message; document.body.appendChild(node); });

  window.__pins = [];
  const conversation = {
    id: "c1", workspaceId: "w1", title: "Noapte de QA", pinned: false, archived: false,
    createdAt: "2026-09-24T21:00:00.000Z", updatedAt: "2026-09-24T21:30:00.000Z",
    lastRunId: "run_1", lastActivityId: "act_1", readAt: null,
  };
  const workspace = { id: "w1", name: "qa-night", rootDir: "C:/qa/qa-night" };
  function Header() {
    const [pinned, setPinned] = React.useState(false);
    window.__pins.push(pinned);
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "6px", height: "40px", padding: "0 16px" }}>
        <h1 style={{ fontSize: "13px", margin: 0 }} data-pinned={String(pinned)}>Noapte de QA</h1>
        <CodevalancheConversationOptionsMenu
          workspaceId="w1"
          workspace={workspace}
          conversations={[conversation]}
          conversation={{ ...conversation, pinned }}
          isActive
          triggerLabel="Opțiuni conversație"
          align="start"
          onPinnedChange={setPinned}
        />
      </div>
    );
  }
  createRoot(document.getElementById("root")).render(<Header />);
  globalThis.__ready = true;
`

const PATH = "**/api/codevalanche/workspaces/w1/conversations/c1"

async function openPage(t: TestContext): Promise<Page> {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "next/navigation": "exports.useRouter = () => ({ push() {}, refresh() {}, replace() {} });",
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "@/lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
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
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } })
  const defaults = createDefaultCodevalancheDesktopSettings()
  const settings = { ...defaults, localization: { ...defaults.localization, uiLocale: "ro" } }
  // Localized surfaces read settings while mounting, so serve them before opening the page.
  await page.route("**/api/codevalanche-desktop/settings", (route) => route.request().method() === "GET"
    ? route.fulfill({ json: { ok: true, settings } })
    : route.fallback())
  await openCodevalancheChromiumBundle(t, script, { page })
  // The lazy import-provenance read the menu makes on open: nothing imported.
  await page.route("**/api/codevalanche/workspaces/w1/conversations/c1/import*", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, provenance: null }) }))
  return page
}

async function openMenu(page: Page) {
  await page.getByRole("button", { name: "Opțiuni conversație" }).click()
  await page.getByRole("menu").waitFor()
}

const RO = CODEVALANCHE_STUDIO_MESSAGES_RO

for (const mode of ["refused", "unreachable"] as const) {
  test(`#208: a rename the server ${mode === "refused" ? "refused" : "never answered"} says why inside the dialog, in Romanian`, async (t) => {
    const page = await openPage(t)
    await page.route(PATH, (route) => mode === "refused"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "EACCES: permission denied, rename 'conversations/c1.json'" }) })
      : route.abort())
    await openMenu(page)
    await page.getByRole("menuitem", { name: RO["studio.remaining.renameChat"] }).click()
    const dialog = page.getByRole("dialog")
    await dialog.waitFor()
    await dialog.getByRole("textbox").fill("Nume nou")
    await dialog.getByRole("button", { name: RO["studio.core.save"] }).click()

    const alert = dialog.getByRole("alert")
    await alert.waitFor({ timeout: 5000 })
    assert.match(await alert.innerText(), new RegExp(RO["studio.conversation.renameFailed"].replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"))
    // The dialog is still open with what was typed, so the person can try again.
    assert.equal(await dialog.getByRole("textbox").inputValue(), "Nume nou")
    assert.equal(await dialog.getByRole("button", { name: RO["studio.core.save"] }).isEnabled(), true)
    // 41d820329 (3 Nov 2026): the machine's words stay in the logs; there is no
    // technical-details fold on screen any more, only the plain sentence.
    const visible = await alert.innerText()
    assert.doesNotMatch(visible, /EACCES|Failed to fetch|permission denied|net::/u, "the raw text stays off the screen")
    assert.equal(await alert.locator("details").count(), 0, "no technical-details fold")
  })
}

test("#208: a pin the server refused rolls back and says so (role=alert), not nothing", async (t) => {
  const page = await openPage(t)
  await page.route(PATH, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "queue_busy" }) }))
  await openMenu(page)
  await page.getByRole("menuitem", { name: RO["studio.remaining.pinChat"] }).click()
  const alert = page.getByRole("alert")
  await alert.waitFor({ timeout: 5000 })
  assert.match(await alert.innerText(), /Nu am putut|nu a putut/u)
  assert.equal(await alert.innerText().then((text) => text.includes(RO["studio.conversation.pinFailed"])), true)
  assert.equal(await page.locator("h1").getAttribute("data-pinned"), "false", "the pin snapped back")
})

test("#208: a read mark the server refused says so too", async (t) => {
  const page = await openPage(t)
  await page.route(PATH, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Internal Server Error" }) }))
  await openMenu(page)
  await page.getByRole("menuitem", { name: RO["studio.remaining.markAsRead"] }).click()
  const alert = page.getByRole("alert")
  await alert.waitFor({ timeout: 5000 })
  assert.equal((await alert.innerText()).includes(RO["studio.conversation.readStateFailed"]), true)
  assert.doesNotMatch(await alert.innerText(), /Internal Server Error/u)
})

test("rename keeps the draft and shows the specific service remedy on each submission", async t => {
  const page = await openPage(t)
  const replies = [
    [504, { error: "native_request_timeout" }, RO["studio.failure.appBusy"]],
    [503, { error: "native_route_unavailable", reason: "fixture-private" }, RO["studio.failure.serviceUnavailable"]],
    [413, { error: "request_body_too_large" }, RO["studio.failure.requestTooLarge"]],
    [409, { error: "session_changed" }, RO["studio.failure.sessionChanged"]],
    [404, { errorCode: "conversation_not_found", error: "Conversation not found." }, RO["studio.failure.conversationGone"]],
  ] as const
  let calls = 0
  await page.route(PATH, route => {
    const [status, payload] = replies[calls++]!
    return route.fulfill({ status, json: { ok: false, ...payload } })
  })
  await openMenu(page)
  await page.getByRole("menuitem", { name: RO["studio.remaining.renameChat"] }).click()
  const dialog = page.getByRole("dialog")
  const actual: string[] = []
  for (const [status] of replies) {
    const draft = `Test ${status}`
    await dialog.getByRole("textbox").fill(draft)
    const response = page.waitForResponse(PATH)
    await dialog.getByRole("button", { name: RO["studio.core.save"] }).click()
    assert.equal((await response).status(), status)
    await dialog.getByRole("alert").waitFor({ timeout: 5000 })
    actual.push(await dialog.getByRole("alert").innerText())
    assert.equal(await dialog.getByRole("textbox").inputValue(), draft)
  }
  assert.equal(calls, replies.length)
  assert.deepEqual(actual, replies.map(([, , message]) => message))
})

test("a link the clipboard refused says so, and a copied one stays quiet", async t => {
  const page = await openPage(t)
  await page.evaluate(() => {
    (window as any).copied = []
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => {
      if ((window as any).refuse) throw new DOMException("Write permission denied.", "NotAllowedError")
      ;(window as any).copied.push(text)
    } } })
    document.execCommand = () => false
  })
  const copy = async () => {
    await openMenu(page)
    await page.getByTestId("conversation-menu-share").click()
    await page.getByTestId("conversation-menu-copy-link").click()
  }
  await copy()
  await page.waitForFunction(() => (window as any).copied.length === 1)
  assert.equal(await page.getByRole("alert").count(), 0)
  await page.evaluate(() => { (window as any).refuse = true })
  await copy()
  const alert = page.getByRole("alert")
  await alert.waitFor({ timeout: 5000 })
  assert.equal(await alert.innerText(), RO["studio.remaining.couldNotCopyLink"])
})
