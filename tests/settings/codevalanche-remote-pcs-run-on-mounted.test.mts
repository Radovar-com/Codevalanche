/**
 * Several PCs, part 6 (18 Dec 2026), MOUNTED: "Run on" for a new
 * conversation. This PC by default (sent here, nothing asked of the shell);
 * another PC (the run starts there and lives on as its conversation, opened
 * in the sidebar and the cover); Automatic choosing this PC (sent here, one
 * plain line why); a PC that cannot take it (the text stays, one line why).
 * Real picker, real submit hook, real remote views, a scriptable shell.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const NOW = Date.parse("2026-12-18T10:00:00Z")
const LAPTOP = "0123456789abcde1"
const PCS = [
  { id: LAPTOP, name: "Laptop", state: "connected", route: "home" },
  { id: "0123456789abcde2", name: "Vechi", state: "offline", lastSeenAt: NOW - 86_400_000 },
]
const CATALOG = {
  ok: true,
  workspaces: [{ id: "w1", name: "creator" }],
  conversations: [{ id: "c9", workspaceId: "w1", title: "Fix the parser", updatedAt: "2026-12-18T10:00:00Z", messages: [{ id: "m1", role: "user", body: "Fix the parser" }] }],
  readAt: NOW,
}

let bundle: Promise<string> | null = null

function build(): Promise<string> {
  return bundle ??= buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/link": `
        const React = require("react");
        module.exports = React.forwardRef((props, ref) => { const { href, prefetch, ...rest } = props; return React.createElement("a", { ...rest, href, ref }); });
        module.exports.default = module.exports;
      `,
      "next/navigation": `
        exports.useRouter = () => ({ push() {}, replace() {}, prefetch() {} });
        exports.usePathname = () => "/studio";
        exports.useSearchParams = () => new URLSearchParams();
      `,
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { SonnerToastHost } from "@/app/_components/SonnerToastHost";
      import { CodevalancheStudioProfileLists, CodevalancheStudioProfileChat } from "@/app/studio/_components/CodevalancheStudioLocalProfiles";
      import { resetCodevalancheStudioRemotePcSelectionForTests } from "@/app/studio/_components/codevalancheStudioRemotePcSelection";
      import { CodevalancheStudioRunOnPicker, useCodevalancheStudioRunOnSubmit } from "@/app/studio/_components/CodevalancheStudioRunOnPicker";
      import { resetCodevalancheRemotePcsForTests } from "@/lib/desktop/codevalancheRemotePcs";
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime";

      const calls: any[] = [];
      const config: any = { pcs: [], catalog: null, start: [], follow: [], waiters: [] };
      const remotePcs = {
        list: async () => ({ ok: true, enabled: true, pcs: config.pcs }),
        connect: async () => ({ ok: false, error: "pc_key_invalid" }),
        check: async () => ({ ok: true, pc: null }),
        rename: async () => ({ ok: true }),
        forget: async () => ({ ok: true, confirmed: true }),
        readConversations: async (pcId: string) => { calls.push(["readConversations", pcId]); return config.catalog; },
        send: async () => ({ ok: false, error: "pc_not_connected" }),
        stop: async () => ({ ok: true, commandId: "cmd_0123456789", replayed: false }),
        answerApproval: async () => ({ ok: true, commandId: "cmd_0123456789", replayed: false }),
        answerQuestion: async () => ({ ok: true, commandId: "cmd_0123456789", replayed: false }),
        followRun: async (pcId: string, runId: string) => { calls.push(["followRun", pcId, runId]); return new Promise((resolve) => config.waiters.push(resolve)); },
        pendingCommands: async () => ({ ok: true, commands: [] }),
        resend: async () => ({ ok: false, error: "pc_unknown" }),
        discard: async () => ({ ok: true }),
        startRun: async (...args: any[]) => { calls.push(["startRun", ...args]); if (config.holdStart) await new Promise((resolve) => { config.releaseStart = resolve; }); return config.start.shift(); },
      };

      function Composer() {
        const [text, setText] = React.useState("");
        const submit = useCodevalancheStudioRunOnSubmit({
          chatInputRef: { current: null },
          agentPrompt: text,
          pendingAttachments: [],
          selectedWorkspace: { rootDir: "C:/fixture" },
          selectedChatModel: { id: "gpt-5" },
          onChangeAgentPrompt: setText,
        }, (event: any) => { event.preventDefault(); calls.push(["submitHere", text]); setText(""); }, true);
        return React.createElement("form", { onSubmit: submit, "data-testid": "composer" },
          React.createElement(CodevalancheStudioRunOnPicker),
          React.createElement("textarea", { "aria-label": "Local composer", value: text, onChange: (event: any) => setText(event.target.value) }),
          React.createElement("button", { type: "submit" }, "Send here"),
        );
      }

      // The Studio's own wiring: the sidebar lists and the chat cover.
      function Studio() {
        return React.createElement("div", { style: { display: "flex", height: "600px" } },
          React.createElement("aside", { style: { width: "280px", display: "flex", flexDirection: "column" } },
            React.createElement(CodevalancheStudioProfileLists, { onManage: () => {} },
              React.createElement("p", null, "LOCAL LIST")),
          ),
          React.createElement("main", { style: { position: "relative", flex: 1, display: "flex", flexDirection: "column" } },
            React.createElement(CodevalancheStudioProfileChat, null, React.createElement(Composer)),
          ),
          React.createElement(SonnerToastHost),
        );
      }

      (globalThis as any).__runOn = {
        calls, config,
        mount(overrides: any) {
          Object.assign(config, overrides || {});
          (window as any).codevalancheDesktop = { remotePcs };
          resetCodevalancheRemotePcsForTests({});
          resetCodevalancheStudioRemotePcSelectionForTests();
          createRoot(document.getElementById("root")).render(React.createElement(Studio));
        },
      };
      installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: "en", timeFormat: "24h" }, writable: true }));
      refreshCodevalancheLocalization().then(() => { (window as any).__ready = true; });
    `,
  })
}

async function open(t: test.TestContext, overrides: Record<string, unknown>) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await build(), { fakeClock: true })
  await page.clock.setSystemTime(NOW)
  await page.evaluate((overrides) => (globalThis as any).__runOn.mount(overrides), overrides)
  const callsOf = (name: string) => page.evaluate((name) => (globalThis as any).__runOn.calls.filter((call: any[]) => call[0] === name), name)
  return { page, errors, callsOf }
}

async function choose(page: Awaited<ReturnType<typeof open>>["page"], option: string) {
  await page.getByTestId("codevalanche-run-on-picker").click()
  await page.getByRole("menuitemradio", { name: option }).click()
}

test("with no other PC there is no Run on, and Send stays here", async (t) => {
  const { page, errors, callsOf } = await open(t, { pcs: [] })
  await page.getByLabel("Local composer").fill("Fix it")
  await page.getByRole("button", { name: "Send here" }).click()
  assert.deepEqual(await callsOf("submitHere"), [["submitHere", "Fix it"]])
  assert.equal(await page.getByTestId("codevalanche-run-on-picker").count(), 0)
  assert.deepEqual(await callsOf("startRun"), [])
  assert.deepEqual(errors, [])
})

test("This PC is the default: nothing is asked of the other PCs", async (t) => {
  const { page, errors, callsOf } = await open(t, { pcs: PCS })
  const picker = page.getByTestId("codevalanche-run-on-picker")
  await picker.waitFor()
  assert.equal(await picker.getAttribute("aria-label"), "Run on: This PC")
  await picker.click()
  const offered = await page.getByRole("menuitemradio").allInnerTexts()
  assert.deepEqual(offered.map((text) => text.trim()), ["This PC", "Laptop", "Automatic"], "an offline PC is not offered")
  await page.keyboard.press("Escape")
  await page.getByLabel("Local composer").fill("Fix it")
  await page.getByRole("button", { name: "Send here" }).click()
  assert.deepEqual(await callsOf("submitHere"), [["submitHere", "Fix it"]])
  assert.deepEqual(await callsOf("startRun"), [])
  assert.deepEqual(errors, [])
})

test("Run on another PC starts it there; it opens as that PC's conversation with one line where it runs", async (t) => {
  const { page, errors, callsOf } = await open(t, {
    pcs: PCS,
    catalog: CATALOG,
    start: [{ ok: true, ranOn: "otherPc", reason: "chosen", pcId: LAPTOP, name: "Laptop", commandId: "cmd_0123456789", runId: "run_7", conversationId: "c9" }],
  })
  await page.getByTestId("codevalanche-run-on-picker").waitFor()
  await choose(page, "Laptop")
  await page.getByLabel("Local composer").fill("Fix the parser")
  await page.getByRole("button", { name: "Send here" }).click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.waitFor()
  assert.deepEqual(await callsOf("startRun"), [["startRun", LAPTOP, "C:/fixture", "gpt-5", "Fix the parser"]])
  assert.deepEqual(await callsOf("submitHere"), [], "nothing was sent here")
  assert.equal(await page.getByLabel("Local composer").inputValue(), "")
  await cover.getByText("Running on Laptop.").waitFor()
  assert.equal((await cover.innerText()).split("Fix the parser").length - 1, 2, "the title and the message once")
  await page.waitForFunction(() => (globalThis as any).__runOn.calls.some((call: any[]) => call[0] === "followRun" && call[2] === "run_7"))
  assert.equal(await page.getByText("LOCAL LIST").count(), 0, "the sidebar shows Laptop's conversations")
  assert.deepEqual(errors, [])
})

test("Automatic choosing this PC sends here and says why in one line", async (t) => {
  const { page, errors, callsOf } = await open(t, { pcs: PCS, start: [{ ok: true, ranOn: "thisPc", reason: "thisPcWithinTie" }] })
  await page.getByTestId("codevalanche-run-on-picker").waitFor()
  await choose(page, "Automatic")
  assert.equal(await page.getByTestId("codevalanche-run-on-picker").getAttribute("aria-label"), "Run on: Automatic")
  await page.getByLabel("Local composer").fill("Fix it")
  await page.getByRole("button", { name: "Send here" }).click()
  await page.getByText("Ran on this PC; the others are about as busy.").waitFor()
  await page.waitForFunction(() => (globalThis as any).__runOn.calls.some((call: any[]) => call[0] === "submitHere"))
  assert.deepEqual(await callsOf("startRun"), [["startRun", "auto", "C:/fixture", "gpt-5", "Fix it"]])
  assert.deepEqual(await callsOf("submitHere"), [["submitHere", "Fix it"]])
  assert.deepEqual(errors, [])
})

test("a PC that cannot take it keeps the text and says why, never a code", async (t) => {
  const { page, errors, callsOf } = await open(t, { pcs: PCS, start: [{ ok: false, error: "pc_cannot_run", name: "Laptop", why: "noProject" }] })
  await page.getByTestId("codevalanche-run-on-picker").waitFor()
  await choose(page, "Laptop")
  await page.getByLabel("Local composer").fill("Fix it")
  await page.getByRole("button", { name: "Send here" }).click()
  await page.getByText("Laptop does not have this project.").waitFor()
  assert.equal(await page.getByLabel("Local composer").inputValue(), "Fix it")
  assert.deepEqual(await callsOf("submitHere"), [])
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /pc_cannot_run|noProject/)
  assert.deepEqual(errors, [])
})

test("Send pressed again while the other PC is asked starts one run, and words typed meanwhile stay", async (t) => {
  const started = { ok: true, ranOn: "otherPc", reason: "chosen", pcId: LAPTOP, name: "Laptop", commandId: "cmd_0123456789", runId: "run_7", conversationId: "c9" }
  const { page, errors, callsOf } = await open(t, { pcs: PCS, catalog: CATALOG, holdStart: true, start: [started, started] })
  await page.getByTestId("codevalanche-run-on-picker").waitFor()
  await choose(page, "Laptop")
  const box = page.getByLabel("Local composer")
  const send = page.getByRole("button", { name: "Send here" })
  await box.fill("Fix the parser")
  await send.click()
  await send.click()
  assert.equal((await callsOf("startRun")).length, 1, "one run for one message")
  await box.fill("Then the lexer")
  await page.evaluate(() => (globalThis as any).__runOn.config.releaseStart())
  await page.getByTestId("codevalanche-remote-conversation").waitFor()
  await page.waitForFunction(() => (globalThis as any).__runOn.calls.some((call: any[]) => call[0] === "followRun"))
  await page.getByRole("button", { name: "Back to this PC" }).click()
  assert.equal(await box.inputValue(), "Then the lexer")
  assert.deepEqual(await callsOf("submitHere"), [])
  assert.deepEqual(errors, [])
})
