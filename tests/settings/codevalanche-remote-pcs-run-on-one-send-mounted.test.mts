/**
 * "Run on" while the other PC has not answered yet, MOUNTED: the real picker
 * and submit hook with a shell whose `startRun` answers only when told
 * (`CodevalancheDesktopHostRemotePcsStartAnswer`). One Enter is one run there,
 * and only the text that left is cleared or sent.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const LAPTOP = "0123456789abcde1"
const SENT = { ok: true, ranOn: "otherPc", reason: "chosen", pcId: LAPTOP, name: "Laptop", commandId: "cmd_0123456789", runId: "run_7", conversationId: "c9" }

let bundle: Promise<string> | null = null
const build = () => bundle ??= buildCodevalancheChromiumBundle({
  stubsBySpec: {
    "next/link": `const React = require("react"); module.exports = (props) => React.createElement("a", props); module.exports.default = module.exports;`,
    "next/navigation": `exports.useRouter = () => ({ push() {}, replace() {}, prefetch() {} }); exports.usePathname = () => "/studio"; exports.useSearchParams = () => new URLSearchParams();`,
  },
  entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SonnerToastHost } from "@/app/_components/SonnerToastHost";
    import { CodevalancheStudioRunOnPicker, useCodevalancheStudioRunOnSubmit } from "@/app/studio/_components/CodevalancheStudioRunOnPicker";
    import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime";

    const state: any = { started: [], here: [], waiting: [] };
    (globalThis as any).__runOn = state;
    const none = async () => ({ ok: false, error: "pc_unknown" });
    (window as any).codevalancheDesktop = { remotePcs: {
      list: async () => ({ ok: true, enabled: true, pcs: [{ id: "${LAPTOP}", name: "Laptop", state: "connected", route: "home" }] }),
      connect: none, check: none, rename: none, forget: none, send: none, stop: none, answerApproval: none, answerQuestion: none,
      followRun: none, pendingCommands: async () => ({ ok: true, commands: [] }), resend: none, discard: none,
      readConversations: async () => ({ ok: true, workspaces: [], conversations: [], readAt: 1 }),
      startRun: (...args: any[]) => { state.started.push(args); return new Promise((resolve) => state.waiting.push(resolve)); },
    } };

    function Composer() {
      const [drafts, setDrafts] = React.useState<any>({ task: "", other: "" });
      const [open, setOpen] = React.useState("task");
      const text = drafts[open];
      const setText = (value: string) => setDrafts((current: any) => ({ ...current, [open]: value }));
      const submit = useCodevalancheStudioRunOnSubmit({
        chatInputRef: { current: null }, agentPrompt: text, pendingAttachments: [],
        selectedWorkspace: { rootDir: "C:/fixture" }, selectedChatModel: { id: "gpt-5" }, onChangeAgentPrompt: setText,
      }, (event: any) => { event.preventDefault(); state.here.push([open, text]); setText(""); }, open === "task");
      return <form onSubmit={submit}>
        <CodevalancheStudioRunOnPicker />
        <textarea aria-label="Composer" value={text} onChange={(event) => setText(event.target.value)} />
        <button type="submit">Send</button>
        <button type="button" onClick={() => setOpen(open === "task" ? "other" : "task")}>Switch</button>
      </form>;
    }
    createRoot(document.getElementById("root")).render(<><Composer /><SonnerToastHost /></>);
    installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: "en", timeFormat: "24h" }, writable: true }));
    refreshCodevalancheLocalization().then(() => { (window as any).__ready = true; });
  `,
})

async function open(t: test.TestContext, option: string) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await build(), {})
  const composer = page.getByLabel("Composer")
  await page.getByTestId("codevalanche-run-on-picker").click()
  await page.getByRole("menuitemradio", { name: option }).click()
  await composer.fill("Fix the parser")
  const read = () => page.evaluate(() => {
    const { started, here } = (globalThis as any).__runOn
    return { started: started.length, here }
  })
  const send = () => page.getByRole("button", { name: "Send" }).click()
  const answer = (value: unknown) => page.evaluate(async (value) => {
    (globalThis as any).__runOn.waiting.splice(0).forEach((resolve: (value: unknown) => void) => resolve(value))
    for (let frame = 0; frame < 3; frame += 1) await new Promise((resolve) => requestAnimationFrame(resolve))
  }, value)
  return { page, errors, composer, read, send, answer }
}

test("a second Send while the other PC has not answered starts nothing twice; a later one still can", async (t) => {
  const { composer, read, send, answer, errors } = await open(t, "Laptop")
  await send()
  await send()
  assert.equal((await read()).started, 1, "one message is one run on the other PC")
  await answer(SENT)
  assert.equal(await composer.inputValue(), "")
  await composer.fill("And the lexer")
  await send()
  assert.equal((await read()).started, 2)
  assert.deepEqual(errors, [])
})

test("what is typed while the first message is leaving is not cleared with it", async (t) => {
  const { composer, send, answer, errors } = await open(t, "Laptop")
  await send()
  await composer.fill("The next thing to do")
  await answer(SENT)
  assert.equal(await composer.inputValue(), "The next thing to do")
  assert.deepEqual(errors, [])
})

test("Automatic answering \"this PC\" never sends the draft of a conversation opened meanwhile", async (t) => {
  const { page, composer, read, send, answer, errors } = await open(t, "Automatic")
  await send()
  await page.getByRole("button", { name: "Switch" }).click()
  await composer.fill("Unfinished thought")
  await answer({ ok: true, ranOn: "thisPc", reason: "thisPcWithinTie" })
  assert.deepEqual((await read()).here, [], "the other conversation's draft was not sent")
  assert.equal(await composer.inputValue(), "Unfinished thought")
  await page.getByText("This could not start on the other computer. Nothing was sent.").waitFor()
  await page.getByRole("button", { name: "Switch" }).click()
  assert.equal(await composer.inputValue(), "Fix the parser", "the new task keeps its text")
  await send()
  await answer({ ok: true, ranOn: "thisPc", reason: "thisPcWithinTie" })
  assert.deepEqual((await read()).here, [["task", "Fix the parser"]], "sent again from its own screen, it goes")
  assert.deepEqual(errors, [])
})
