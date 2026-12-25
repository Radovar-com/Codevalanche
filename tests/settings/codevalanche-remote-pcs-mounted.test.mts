/**
 * Several PCs, part 4 (18 Dec 2026), MOUNTED: Settings → Connections →
 * Computers (the list, the add flow with the big number, the host's key) and
 * the Studio side (the "This PC ▾" picker, the other PC's conversation list,
 * the conversation). Part 5: a message, Stop, an approval, a question and a
 * Send whose fate is unknown, each through the shell. Real components, the real English bundle, a
 * scriptable shell in a real browser.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { expect } from "@playwright/test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const NOW = Date.parse("2026-12-18T10:00:00Z")

const UNWORDED_QUESTION = "The agent asked a question without wording it. Choose an option or write your answer."

const LOAD = {
  overall: "elevated",
  cpuPercent: 93.4,
  memoryAvailableBytes: 4 * 1024 ** 3,
  memoryTotalBytes: 16 * 1024 ** 3,
  receivedAt: NOW,
  heaviest: "Refactor the parser",
}

const PCS = [
  { id: "0123456789abcdef", name: "Birou", state: "connected", route: "home", load: LOAD },
  { id: "0123456789abcde1", name: "Laptop", state: "connected", route: "internet" },
  { id: "0123456789abcde2", name: "Vechi", state: "offline", lastSeenAt: null },
]

const CATALOG = {
  ok: true,
  workspaces: [{ id: "w1", name: "creator" }],
  conversations: [
    {
      id: "c1",
      workspaceId: "w1",
      title: "Fix the parser",
      updatedAt: "2026-12-18T09:00:00Z",
      messages: [
        { id: "m1", role: "user", body: "Why does the parser fail?" },
        { id: "m2", role: "assistant", body: "The tokenizer drops the last line." },
      ],
    },
  ],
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
      import { CodevalancheRemotePcsSection } from "@/app/studio/settings/_components/CodevalancheRemotePcsSection";
      import { CodevalancheStudioProfileLists, CodevalancheStudioProfileChat } from "@/app/studio/_components/CodevalancheStudioLocalProfiles";
      import { resetCodevalancheRemotePcsForTests } from "@/lib/desktop/codevalancheRemotePcs";
      import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime";

      const calls: any[] = [];
      const config: any = { enabled: true, pcs: [], connect: null, check: [], catalog: null, pairingKey: null, devices: [], send: [], follow: [], followWaiters: [], resend: [], forgetConfirmed: true };
      const write = () => ({ ok: true, commandId: "cmd_0123456789", replayed: false });
      const remotePcs = {
        list: async () => { calls.push(["list"]); if (config.listResult) return config.listResult; return { ok: true, enabled: config.enabled, pcs: config.enabled ? config.pcs : [] }; },
        connect: async (key: string) => { calls.push(["connect", key]); return config.connect; },
        check: async (pcId: string) => { calls.push(["check", pcId]); const next = config.check.shift(); if (next && next.ok && next.pc) config.pcs = [next.pc]; return next || { ok: true, pc: config.pcs[0] }; },
        rename: async (pcId: string, name: string) => { calls.push(["rename", pcId, name]); config.pcs = config.pcs.map((pc: any) => pc.id === pcId ? { ...pc, name } : pc); return { ok: true }; },
        forget: async (pcId: string) => { calls.push(["forget", pcId]); config.pcs = config.pcs.filter((pc: any) => pc.id !== pcId); return { ok: true, confirmed: config.forgetConfirmed }; },
        readConversations: async (pcId: string) => { calls.push(["readConversations", pcId]); return config.catalog; },
        send: async (pcId: string, conversationId: string, text: string) => { calls.push(["send", pcId, conversationId, text]); return config.send.shift(); },
        stop: async (pcId: string, runId: string) => { calls.push(["stop", pcId, runId]); return config.stopResult ?? write(); },
        answerApproval: async (...args: any[]) => { calls.push(["answerApproval", ...args]); return write(); },
        answerQuestion: async (...args: any[]) => { calls.push(["answerQuestion", ...args]); return write(); },
        followRun: async (pcId: string, runId: string) => {
          calls.push(["followRun", pcId, runId]);
          if (config.follow.length) return config.follow.shift();
          return new Promise((resolve) => config.followWaiters.push(resolve));
        },
        pendingCommands: async (pcId: string) => {
          calls.push(["pendingCommands", pcId]);
          if (config.holdPending) await new Promise(resolve => { config.releasePending = resolve; });
          return config.pending?.[pcId] ?? { ok: true, commands: [] };
        },
        resend: async (pcId: string, commandId: string) => { calls.push(["resend", pcId, commandId]); return config.resend.shift(); },
        discard: async (pcId: string, commandId: string) => {
          calls.push(["discard", pcId, commandId]);
          if (config.holdDiscard) return new Promise(resolve => (config.discards ??= []).push(resolve));
          return { ok: true };
        },
        startRun: async () => ({ ok: true, ranOn: "thisPc", reason: "noOtherPc" }),
      };
      const mobileBridge = {
        getState: async (request: unknown) => {
          calls.push(["getState", request]);
          const ready = config.access && !(config.starting > 0);
          if (config.access && !ready) config.starting--;
          return {
            ok: true, status: ready ? "ready" : config.access ? "starting" : "disabled",
            accessEnabled: !!config.access, accessActivation: { temporary: false, expiresAt: null },
            endpoints: [], deviceCount: 0, lastAuditAt: null,
            boundHost: "127.0.0.1", port: 7788, transport: "lan", delegation: "local-owner",
            pairing: ready ? "available" : "requires_tls", ...config.overrideState,
          };
        },
        listDevices: async () => ({ ok: true, devices: config.devices }),
        enable: async () => { calls.push(["enable"]); config.access = config.enableResult?.ok ?? true; return config.enableResult ?? { ok: true, accessEnabled: true }; },
        openPairing: async () => { calls.push(["openPairing"]); return { ok: true, code: "482913", expiresAt: Date.now() + 300000, endpoints: ["https://192.168.1.20:7788"], qrPayload: "{}", pairingKey: config.pairingKey }; },
        approveDevice: async (deviceId: string) => { calls.push(["approve", deviceId]); return { ok: true }; },
        revokeDevice: async (deviceId: string) => { calls.push(["revoke", deviceId]); return { ok: true }; },
        renameDevice: async (deviceId: string, name: string) => ({ ok: true, name }),
      };

      function Studio() {
        return React.createElement("div", { style: { display: "flex", height: "600px" } },
          React.createElement("aside", { style: { width: "280px", display: "flex", flexDirection: "column" } },
            React.createElement(CodevalancheStudioProfileLists, { onManage: () => calls.push(["manage"]) },
              React.createElement("p", null, "LOCAL LIST")),
          ),
          React.createElement("main", { style: { position: "relative", flex: 1, display: "flex", flexDirection: "column" } },
            React.createElement(CodevalancheStudioProfileChat, null, React.createElement("textarea", { "aria-label": "Local composer" })),
          ),
        );
      }

      let root: any = null;
      (globalThis as any).__pcs = {
        calls, config,
        mount(kind: string, overrides: any) {
          Object.assign(config, overrides || {});
          (window as any).codevalancheDesktop = { capabilities: { mobileBridge: true }, remotePcs, mobileBridge };
          resetCodevalancheRemotePcsForTests({});
          root?.unmount();
          root = createRoot(document.getElementById("root"));
          root.render(React.createElement(kind === "studio" ? Studio : CodevalancheRemotePcsSection));
        },
        configure(next: any) { Object.assign(config, next || {}); },
        follow(result: any) { const waiter = config.followWaiters.shift(); if (waiter) waiter(result); else config.follow.push(result); },
      };
      installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: (window as any).__locale || "en", timeFormat: "24h" }, writable: true }));
      (globalThis as any).__relocalize = async (locale: string) => { (window as any).__locale = locale; await refreshCodevalancheLocalization(); };
      refreshCodevalancheLocalization().then(() => { (window as any).__ready = true; });
    `,
  })
}

async function open(t: test.TestContext, kind: "settings" | "studio", overrides: Record<string, unknown>, initialCss?: string) {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await build(), { fakeClock: true, ...(initialCss === undefined ? {} : { initialCss }) })
  await page.clock.setSystemTime(NOW)
  await page.evaluate(({ kind, overrides }) => (globalThis as any).__pcs.mount(kind, overrides), { kind, overrides })
  return { page, errors, text: () => page.evaluate(() => document.body.innerText) }
}

test("disabled Studio keeps the local list and stops after the first feature read", async (t) => {
  const { page, errors } = await open(t, "studio", { enabled: false, pcs: PCS })
  await page.getByText("LOCAL LIST").waitFor()
  await page.clock.runFor(16_000)
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__pcs.calls), [["list"]])
  assert.equal(await page.getByTestId("codevalanche-remote-pc-picker-slot").count(), 0)
  assert.deepEqual(errors, [])
})

test("with the switch off, Computers draws nothing at all", async (t) => {
  const { page, errors, text } = await open(t, "settings", { enabled: false, pcs: PCS })
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "list"))
  await page.clock.runFor(500)
  assert.equal((await text()).trim(), "")
  assert.deepEqual(errors, [])
})

test("a saved list that cannot be read says so, and the computers show once it can", async (t) => {
  const { page, errors } = await open(t, "settings", { listResult: { ok: false, error: "host_authority_unavailable" }, pcs: PCS })
  await page.getByRole("alert").getByText("Something went wrong, and the cause is not known. Try again.").waitFor()
  assert.equal(await page.getByTestId("codevalanche-remote-pcs-empty").count(), 0)
  await page.evaluate(() => (globalThis as any).__pcs.configure({ listResult: null }))
  await page.clock.runFor(5_500)
  await page.getByText("Birou", { exact: true }).waitFor()
  assert.equal(await page.getByRole("alert").count(), 0)
  assert.deepEqual(errors, [])
})

test("phone access is a separate switch: Computers still draws with it on", async (t) => {
  const { page, errors } = await open(t, "settings", { phoneCompanionEnabled: true, pcs: PCS })
  await page.getByText("Birou", { exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "Let a computer connect" }).count(), 1)
  assert.deepEqual(errors, [])
})

test("all 18 languages draw Computers in their own words", async (t) => {
  const { page, errors, text } = await open(t, "settings", { pcs: [PCS[0]] })
  const languages = [
    ["en", "Other computers"], ["ro", "Alte calculatoare"], ["de", "Andere Computer"], ["fr", "Autres ordinateurs"],
    ["es", "Otros equipos"], ["it", "Altri computer"], ["pt-BR", "Outros computadores"], ["tr", "Diğer bilgisayarlar"],
    ["ru", "Другие компьютеры"], ["id", "Komputer lain"], ["vi", "Máy tính khác"], ["ja", "ほかのコンピューター"],
    ["ko", "다른 컴퓨터"], ["zh-Hans", "其他电脑"], ["zh-Hant", "其他電腦"], ["ar", "أجهزة كمبيوتر أخرى"], ["hi", "दूसरे कंप्यूटर"], ["ta", "மற்ற கணினிகள்"],
  ]
  for (const [locale, others] of languages) {
    await page.evaluate(async (locale) => {
      await (globalThis as any).__relocalize(locale)
      ;(globalThis as any).__pcs.mount("settings", {})
    }, locale)
    await page.getByText(others, { exact: true }).first().waitFor({ timeout: 5000 })
    assert.doesNotMatch(await text(), /test profile|Testprofil|profil de test/i, locale)
  }
  assert.deepEqual(errors, [])
})

test("the list shows each PC's state, route and load chip, with no id on screen", async (t) => {
  const { page, errors, text } = await open(t, "settings", { pcs: PCS })
  await page.getByText("Birou", { exact: true }).waitFor()
  const rendered = await text()
  assert.match(rendered, /Other computers/)
  assert.match(rendered, /continue them from here/)
  assert.doesNotMatch(rendered, /Read only for now|test profile|source profile/i)
  assert.match(rendered, /Home network/)
  assert.match(rendered, /Over the internet/)
  assert.equal(await page.locator('[data-presence="connected"]').count(), 2)
  assert.equal(await page.locator('[data-presence="offline"]').count(), 1)
  assert.match(rendered, /Offline/)
  assert.match(rendered, /Processor 93%/)
  assert.match(rendered, /4(\.0)? GB memory free/)
  assert.match(rendered, /Heaviest: Refactor the parser/)
  assert.doesNotMatch(rendered, /0123456789abcde/)
  // The load line is separate items with a gap: no "·" left at a line end when it wraps.
  assert.doesNotMatch(await page.getByTestId("codevalanche-remote-pc-load").first().innerText(), /·/)
  // Rename and Remove are the same kind of button side by side.
  const shapes = await page.evaluate(() => [...document.querySelectorAll("button")]
    .filter((button) => ["Rename", "Remove"].includes(button.textContent ?? ""))
    .map((button) => button.className))
  assert.ok(shapes.length >= 2)
  assert.equal(new Set(shapes).size, 1, "Rename and Remove share one shape")
  assert.deepEqual(errors, [])
})

test("pasting a key waits with the big number, then says it is connected", async (t) => {
  const waiting = { id: "0123456789abcdef", name: "Birou", state: "waitingForApproval", matchNumber: "4821" }
  const { page, errors, text } = await open(t, "settings", {
    pcs: [],
    connect: { ok: true, pc: waiting },
    check: [{ ok: true, pc: waiting }, { ok: true, pc: { id: waiting.id, name: "Birou", state: "connected", route: "home" } }],
  })
  await page.getByRole("button", { name: "Connect to a computer" }).click()
  // No Connect button until something is pasted (hidden, not disabled).
  assert.equal(await page.getByRole("button", { name: "Connect", exact: true }).count(), 0)
  await page.getByLabel("Pairing key").fill("cva-pair:AAAA")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await page.getByText("Waiting for approval on Birou").first().waitFor()
  assert.match(await text(), /4821/)
  for (let step = 0; step < 40 && !(await text()).includes("Connected to Birou"); step += 1) await page.clock.runFor(250)
  assert.match(await text(), /Connected to Birou/)
  const calls = await page.evaluate(() => (globalThis as any).__pcs.calls)
  assert.deepEqual(calls.find((call: any[]) => call[0] === "connect"), ["connect", "cva-pair:AAAA"])
  assert.ok(calls.filter((call: any[]) => call[0] === "check").length >= 2)
  assert.deepEqual(errors, [])
})

test("while waiting, the number shows once: in the big card, while the row shows only its state", async (t) => {
  const waiting = { id: "0123456789abcdef", name: "Birou", state: "waitingForApproval", matchNumber: "4821" }
  const { page, errors } = await open(t, "settings", {
    pcs: [waiting],
    connect: { ok: true, pc: waiting },
    check: [{ ok: true, pc: waiting }],
  })
  // The row alone: its state, no number.
  const row = page.getByTestId("codevalanche-remote-pc-row")
  await row.getByText("Waiting for approval on Birou").waitFor()
  assert.equal(await row.getByTestId("codevalanche-remote-pc-match-number").count(), 0)
  assert.doesNotMatch(await row.innerText(), /4821/)
  await page.getByRole("button", { name: "Connect to a computer" }).click()
  await page.getByLabel("Pairing key").fill("cva-pair:AAAA")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await page.getByTestId("codevalanche-remote-pc-waiting").waitFor()
  assert.equal(await page.getByTestId("codevalanche-remote-pc-match-number").count(), 1, "one number on screen")
  assert.equal(await page.getByTestId("codevalanche-remote-pc-waiting").getByTestId("codevalanche-remote-pc-match-number").count(), 1, "in the big card")
  assert.deepEqual(errors, [])
})

test("Remove asks first, tells the other PC, and says nothing more when it confirmed", async (t) => {
  const { page, errors } = await open(t, "settings", { pcs: PCS })
  await page.getByText("Birou", { exact: true }).waitFor()
  await page.getByRole("button", { name: "Remove" }).first().click()
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"))
  await dialog.getByText("Remove Birou?").waitFor()
  assert.match(await dialog.innerText(), /This PC stops reading Birou, and Birou is told to forget this PC\./)
  assert.doesNotMatch(await dialog.innerText(), /Remove this PC there too/)
  assert.equal(await page.evaluate(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "forget")), false, "nothing is forgotten before the answer")
  await dialog.getByRole("button", { name: "Remove" }).click()
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "forget" && call[1] === "0123456789abcdef"))
  await page.getByText("Birou", { exact: true }).waitFor({ state: "detached" })
  assert.equal(await page.getByTestId("codevalanche-remote-pc-removed-note").count(), 0)
  assert.deepEqual(errors, [])
})

test("when the other PC did not confirm, one quiet line says to remove this PC there too", async (t) => {
  const { page, errors } = await open(t, "settings", { pcs: PCS, forgetConfirmed: false })
  await page.getByText("Birou", { exact: true }).waitFor()
  await page.getByRole("button", { name: "Remove" }).first().click()
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"))
  await dialog.getByRole("button", { name: "Remove" }).click()
  const note = page.getByTestId("codevalanche-remote-pc-removed-note")
  await note.waitFor()
  assert.equal(await note.innerText(), "Birou could not be told. Remove this PC there too, in Settings › Connections › Computers.")
  assert.equal(await note.getAttribute("role"), "status")
  assert.deepEqual(errors, [])
})

test("a refused key is one plain sentence, never the code", async (t) => {
  const { page, errors, text } = await open(t, "settings", { pcs: [], connect: { ok: false, error: "pc_key_expired" } })
  await page.getByRole("button", { name: "Connect to a computer" }).click()
  await page.getByLabel("Pairing key").fill("cva-pair:OLD")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await page.getByRole("alert").waitFor()
  const rendered = await text()
  assert.match(rendered, /This key has expired\. Make a new one on the other computer\./)
  assert.doesNotMatch(rendered, /pc_key_expired/)
  assert.deepEqual(errors, [])
})

test("the PC card refuses a loopback listener that advertises addresses, before any activation", async (t) => {
  const { page, errors } = await open(t, "settings", { overrideState: { endpoints: ["https://192.168.1.20:7788"] } })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  assert.deepEqual(await callsOf(page, "enable"), [])
  assert.deepEqual(await callsOf(page, "openPairing"), [])
  assert.deepEqual(errors, [])
})

test("one scoped read at a time until the local TLS listener is ready, then only one key", async (t) => {
  const { page, errors } = await open(t, "settings", { starting: 2, pairingKey: "cva-pair:eyJ2IjoxfQ" })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  assert.deepEqual(await callsOf(page, "openPairing"), [])
  await page.clock.runFor(1500)
  assert.deepEqual(await callsOf(page, "enable"), [["enable"]])
  assert.deepEqual(await callsOf(page, "openPairing"), [["openPairing"]])
  for (const call of await callsOf(page, "getState")) assert.deepEqual(call, ["getState", { scope: "local_pc" }])
  assert.deepEqual(errors, [])
})

test("leaving the Computers card during TLS startup cancels the pending key", async (t) => {
  const { page, errors } = await open(t, "settings", { starting: 10 })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  assert.deepEqual(await callsOf(page, "enable"), [["enable"]])
  await page.evaluate(() => (globalThis as any).__pcs.mount("studio", {}))
  await page.clock.runFor(5000)
  assert.deepEqual(await callsOf(page, "openPairing"), [])
  assert.deepEqual(errors, [])
})

test("a rejected enable never opens pairing", async (t) => {
  const { page, errors, text } = await open(t, "settings", {
    enableResult: { ok: false, accessEnabled: false },
    pairingKey: "cva-pair:eyJ2IjoxfQ",
  })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  assert.deepEqual(await callsOf(page, "enable"), [["enable"]])
  assert.deepEqual(await callsOf(page, "openPairing"), [])
  assert.match(await text(), /Couldn't make a key/)
  assert.deepEqual(errors, [])
})

test("this PC makes a one-use key and allows the computer that pasted it", async (t) => {
  const { page, errors, text } = await open(t, "settings", {
    pcs: [],
    pairingKey: "cva-pair:eyJ2IjoxfQ",
    devices: [{ deviceId: "dev_0123456789abcdef", name: "Laptop", deviceKind: "pc", approval: "pending", matchNumber: "4821", createdAt: NOW, lastSeenAt: NOW }],
  })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  await page.getByText("cva-pair:eyJ2IjoxfQ").waitFor()
  assert.match(await text(), /Expires in 5:00/)
  await page.getByRole("button", { name: "Allow" }).click()
  const calls = await page.evaluate(() => (globalThis as any).__pcs.calls.map((call: any[]) => call[0]))
  assert.deepEqual(calls.filter((name: string) => ["enable", "openPairing", "approve"].includes(name)), ["enable", "openPairing", "approve"])
  assert.deepEqual(errors, [])
})

test("the key's countdown follows the clock and the key goes when it expires", async (t) => {
  const { page, errors, text } = await open(t, "settings", { pcs: [], pairingKey: "cva-pair:eyJ2IjoxfQ" })
  await page.getByRole("button", { name: "Let a computer connect" }).click()
  await page.getByText("cva-pair:eyJ2IjoxfQ").waitFor()
  assert.match(await text(), /Expires in 5:00/)
  await page.clock.runFor(61_000)
  assert.match(await text(), /Expires in 3:59/)
  await page.clock.runFor(240_000)
  assert.doesNotMatch(await text(), /cva-pair:eyJ2IjoxfQ/, "the expired key is gone")
  assert.doesNotMatch(await text(), /Expires in/)
  assert.deepEqual(errors, [])
})

async function openConversation(t: test.TestContext, overrides: Record<string, unknown>) {
  const opened = await open(t, "studio", { pcs: PCS, catalog: CATALOG, ...overrides })
  const { page } = opened
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").click()
  await page.getByTestId("codevalanche-remote-conversation").waitFor()
  return opened
}

type Page = Awaited<ReturnType<typeof open>>["page"]
const callsOf = (page: Page, name: string) =>
  page.evaluate((name) => (globalThis as any).__pcs.calls.filter((call: any[]) => call[0] === name), name)

const lostSend = { commandId: "cmd_lost_0001", kind: "send" }
const lostStop = { commandId: "cmd_lost_0002", kind: "stop" }

test("reopening Studio shows an offline PC's unknown Stop without selecting or replaying it", async (t) => {
  const pc = PCS[2]
  const { page, errors, text } = await open(t, "studio", {
    pcs: [pc, { id: PCS[0].id, name: PCS[0].name, state: "removed" }],
    pending: { [pc.id]: { ok: true, commands: [lostStop] } },
  })
  const local = page.getByRole("textbox", { name: "Local composer" })
  await local.fill("local draft")
  const notice = page.getByTestId("codevalanche-remote-pc-picker-slot").getByRole("status")
  await expect(notice).toHaveText("Stop unconfirmed on Vechi. Check before trying again.", { timeout: 2000 })
  await page.clock.runFor(16_000)
  assert.equal(await local.inputValue(), "local draft")
  assert.doesNotMatch(await text(), /cmd_lost|Send again|Discard/)
  const calls = await page.evaluate(() => (globalThis as any).__pcs.calls.filter(([name]: string[]) => name !== "list"))
  assert.deepEqual(calls, [["pendingCommands", pc.id]])
  await page.evaluate(() => (globalThis as any).__pcs.configure({ pcs: [] }))
  await page.clock.runFor(6000)
  await expect(notice).toHaveCount(0)
  assert.deepEqual(errors, [])
})

test("reopening Studio keeps a late Send notice outside the chat and preserves a new draft", async (t) => {
  const { page, errors, text } = await openConversation(t, {
    pcs: [PCS[0]], holdPending: true, pending: { [PCS[0].id]: { ok: true, commands: [lostSend] } },
  })
  const box = page.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("new draft")
  assert.deepEqual(await callsOf(page, "pendingCommands"), [["pendingCommands", PCS[0].id]])
  await page.evaluate(() => (globalThis as any).__pcs.config.releasePending())
  const notice = page.getByTestId("codevalanche-remote-pc-picker-slot").getByRole("status")
  await expect(notice).toHaveText("Send unconfirmed on Birou. Check before trying again.")
  assert.equal(await notice.getByRole("button").count(), 0)
  assert.doesNotMatch(await text(), /cmd_lost|Send again|Discard/)
  assert.equal(await page.getByTestId("codevalanche-remote-pending").count(), 0)
  assert.equal(await box.inputValue(), "new draft")
  await expect(box).toBeFocused()
  for (const method of ["send", "stop", "resend", "discard", "followRun"]) assert.deepEqual(await callsOf(page, method), [])
  assert.deepEqual(errors, [])
})

test("reopening Studio distinguishes mixed results and failed checks, scoped to the selected PC", async (t) => {
  const { page, errors, text } = await open(t, "studio", {
    pcs: [PCS[0], PCS[2]], catalog: CATALOG,
    pending: {
      [PCS[0].id]: { ok: true, commands: [lostSend, lostStop] },
      [PCS[2].id]: { ok: true, commands: [{ ...lostSend, text: "invalid payload" }] },
    },
  })
  const slot = page.getByTestId("codevalanche-remote-pc-picker-slot")
  await expect(slot.getByRole("status")).toHaveCount(2, { timeout: 2000 })
  assert.match(await text(), /Unconfirmed commands on Birou/)
  assert.match(await text(), /Couldn’t check commands on Vechi/)
  assert.doesNotMatch(await text(), /invalid payload|cmd_lost/)
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await expect(slot.getByRole("status")).toHaveCount(1)
  assert.doesNotMatch(await text(), /Vechi/)
  assert.equal((await callsOf(page, "pendingCommands")).length, 2)
  assert.deepEqual(errors, [])
})

test("the picker opens another PC's conversation with its own composer, and Back returns to this PC", async (t) => {
  const { page, errors, text } = await open(t, "studio", { pcs: PCS, catalog: CATALOG })
  await page.getByTestId("codevalanche-remote-pc-picker").waitFor()
  const local = page.getByRole("textbox", { name: "Local composer" })
  await local.fill("local draft")
  assert.match(await text(), /This PC/)
  assert.match(await text(), /LOCAL LIST/)
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").waitFor()
  assert.doesNotMatch(await text(), /LOCAL LIST/)
  await page.getByText("Fix the parser").click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.waitFor()
  assert.equal(await local.count(), 0, "the covered local composer is still accessible")
  const shown = await cover.innerText()
  assert.match(shown, /Why does the parser fail\?/)
  assert.match(shown, /The tokenizer drops the last line\./)
  assert.equal(await cover.getByRole("textbox", { name: "Message the agent on Birou" }).count(), 1)
  // Nothing typed: no Send button (hidden, never greyed out).
  assert.equal(await page.getByTestId("codevalanche-remote-send").count(), 0)
  await page.getByRole("button", { name: "Back to this PC" }).click()
  await page.getByText("LOCAL LIST").waitFor()
  assert.equal(await local.inputValue(), "local draft")
  assert.equal(await page.getByTestId("codevalanche-remote-conversation").count(), 0)
  assert.deepEqual(errors, [])
})

test("a message runs on the other PC: Stop, an approval and a question are answered through the shell, and the answer streams", async (t) => {
  const { page, errors } = await openConversation(t, { send: [{ ok: true, commandId: "cmd_0123456789", replayed: false, runId: "run_1" }] })
  const cover = page.getByTestId("codevalanche-remote-conversation")
  const box = cover.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Run the tests")
  await box.press("Enter")
  await page.getByTestId("codevalanche-remote-stop").waitFor()
  assert.deepEqual(await callsOf(page, "send"), [["send", "0123456789abcdef", "c1", "Run the tests"]])
  assert.equal(await box.inputValue(), "", "the message left, so the composer is empty")
  assert.match(await cover.innerText(), /Run the tests/)
  assert.match(await cover.innerText(), /Working on Birou/)

  await page.evaluate(() => (globalThis as any).__pcs.follow({ ok: true, runId: "run_1", answer: "Running the suite.", approval: { approvalId: "ap_1", allowAlways: true, title: "Run a command", command: "npm test" }, question: null, ended: null }))
  await cover.getByText("The agent on Birou asks for permission").waitFor()
  assert.match(await cover.innerText(), /npm test/)
  assert.match(await cover.innerText(), /Running the suite\./)
  await cover.getByRole("button", { name: "Always allow" }).click()
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "answerApproval"))
  assert.deepEqual(await callsOf(page, "answerApproval"), [["answerApproval", "0123456789abcdef", "run_1", "ap_1", "allowAlways"]])
  await cover.getByText("The agent on Birou asks for permission").waitFor({ state: "detached" })

  await page.evaluate(() => (globalThis as any).__pcs.follow({ ok: true, runId: "run_1", answer: "Two tests fail.", approval: null, question: { requestId: "q_1", questions: [{ id: "q", prompt: "Which one first?", multiSelect: false, allowOther: true, options: [{ id: "a", label: "parser" }, { id: "b", label: "lexer" }] }] }, ended: null }))
  await cover.getByText("Which one first?").waitFor()
  // The Answer button shows once something is chosen.
  assert.equal(await cover.getByRole("button", { name: "Answer" }).count(), 0)
  await cover.getByRole("radio", { name: "parser" }).click()
  await cover.getByRole("button", { name: "Answer" }).click()
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "answerQuestion"))
  assert.deepEqual(await callsOf(page, "answerQuestion"), [["answerQuestion", "0123456789abcdef", "run_1", "q_1", { q: { selectedOptionIds: ["a"] } }]])

  // A question without words says so, and still takes an answer.
  await page.evaluate(() => (globalThis as any).__pcs.follow({ ok: true, runId: "run_1", answer: "Two tests fail.", approval: null, question: { requestId: "q_2", questions: [{ id: "q", prompt: "", promptCode: "unworded", multiSelect: false, allowOther: true, options: [{ id: "a", label: "Yes" }] }] }, ended: null }))
  await cover.getByText(UNWORDED_QUESTION).waitFor()
  await cover.getByRole("radiogroup", { name: UNWORDED_QUESTION }).waitFor()

  await page.getByTestId("codevalanche-remote-stop").click()
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "stop"))
  assert.deepEqual(await callsOf(page, "stop"), [["stop", "0123456789abcdef", "run_1"]])

  // The run ends: the catalog is read again and holds the exchange; nothing is drawn twice.
  const before = (await callsOf(page, "readConversations")).length
  await page.evaluate(() => {
    const pcs = (globalThis as any).__pcs
    const conversation = pcs.config.catalog.conversations[0]
    pcs.configure({ catalog: { ...pcs.config.catalog, conversations: [{ ...conversation, messages: [...conversation.messages, { id: "m3", role: "user", body: "Run the tests" }, { id: "m4", role: "assistant", body: "Two tests fail. Fixed both." }] }] } })
    pcs.follow({ ok: true, runId: "run_1", answer: "Two tests fail. Fixed both.", approval: null, question: null, ended: "finished" })
  })
  await page.getByTestId("codevalanche-remote-stop").waitFor({ state: "detached" })
  await cover.getByText("Two tests fail. Fixed both.").waitFor()
  assert.ok((await callsOf(page, "readConversations")).length > before)
  const shown = await cover.innerText()
  assert.equal(shown.split("Run the tests").length - 1, 1, "the message shows once")
  assert.equal(shown.split("Two tests fail. Fixed both.").length - 1, 1, "the answer shows once")
  assert.doesNotMatch(shown, /run_1|ap_1|cmd_/)
  assert.deepEqual(errors, [])
})

test("a Send whose fate is unknown waits quietly: Send again uses the same command, Discard gives the text back", async (t) => {
  const { page, errors } = await openConversation(t, {
    send: [{ ok: false, error: "pc_command_unsent", commandId: "cmd_0123456789" }, { ok: false, error: "pc_command_unsent", commandId: "cmd_9876543210" }],
    resend: [{ ok: true, commandId: "cmd_0123456789", replayed: true, runId: "run_2" }],
  })
  const cover = page.getByTestId("codevalanche-remote-conversation")
  const box = cover.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Ship it")
  await box.press("Enter")
  await cover.getByText("Not sure this reached Birou.").waitFor()
  // While one waits, no second Send.
  await box.fill("Another")
  assert.equal(await page.getByTestId("codevalanche-remote-send").count(), 0)
  await box.fill("")
  await cover.getByRole("button", { name: "Send again" }).click()
  await page.getByTestId("codevalanche-remote-stop").waitFor()
  assert.deepEqual(await callsOf(page, "resend"), [["resend", "0123456789abcdef", "cmd_0123456789"]])
  assert.equal(await cover.getByText("Not sure this reached Birou.").count(), 0)
  await page.evaluate(() => (globalThis as any).__pcs.follow({ ok: true, runId: "run_2", answer: "", approval: null, question: null, ended: "cancelled" }))
  await cover.getByText("Stopped.").waitFor()

  await box.fill("Ship it again")
  await box.press("Enter")
  await cover.getByText("Not sure this reached Birou.").waitFor()
  await cover.getByRole("button", { name: "Discard" }).click()
  await cover.getByText("Not sure this reached Birou.").waitFor({ state: "detached" })
  assert.deepEqual(await callsOf(page, "discard"), [["discard", "0123456789abcdef", "cmd_9876543210"]])
  assert.equal(await box.inputValue(), "Ship it again", "the discarded text is back in the composer")
  assert.deepEqual(errors, [])
})

for (const scenario of ["repeat", "refused", "switch"] as const) {
  test("pending discard keeps the original message and later typing once: " + scenario, async t => {
    const { page, errors } = await openConversation(t, {
      catalog: { ...CATALOG, conversations: [...CATALOG.conversations, { ...CATALOG.conversations[0], id: "c2", title: "Other task" }] },
      send: [{ ok: false, error: "pc_command_unsent", commandId: "cmd_0123456789" }],
      holdDiscard: true,
    })
    const box = page.getByRole("textbox", { name: "Message the agent on Birou" })
    const discard = page.getByRole("button", { name: "Discard" })
    const resend = page.getByRole("button", { name: "Send again" })
    const pending = page.getByTestId("codevalanche-remote-pending")
    const finish = (ok: boolean) => page.evaluate(ok => {
      const { discards } = (globalThis as any).__pcs.config
      for (const resolve of discards.splice(0)) resolve(ok ? { ok } : { ok, error: "host_authority_unavailable" })
    }, ok)
    await box.fill("Previous")
    await box.press("Enter")
    await pending.waitFor()
    await box.fill("Newer")
    if (scenario === "repeat") {
      await discard.evaluate(button => { (button as HTMLElement).click(); (button as HTMLElement).click() })
    } else await discard.click()
    if (scenario === "switch") {
      await page.getByText("Other task", { exact: true }).click()
      await box.fill("Other draft")
      await page.getByText("Fix the parser", { exact: true }).click()
      assert.equal(await box.inputValue(), "Newer")
      assert.equal(await pending.count(), 1)
      assert.equal(await discard.count(), 0)
      assert.equal(await resend.count(), 0)
      await page.getByText("Other task", { exact: true }).click()
      await finish(true)
      assert.equal(await box.inputValue(), "Other draft")
      await page.getByText("Fix the parser", { exact: true }).click()
    } else if (scenario === "refused") {
      await finish(false)
      assert.equal(await box.inputValue(), "Newer")
      assert.equal(await pending.count(), 1)
      await resend.waitFor({ timeout: 3000 })
      await discard.click()
      await finish(true)
    } else await finish(true)
    await pending.waitFor({ state: "detached" })
    await expect(box).toHaveValue("Previous\nNewer")
    const attempt = ["discard", "0123456789abcdef", "cmd_0123456789"]
    assert.deepEqual(await callsOf(page, "discard"), scenario === "refused" ? [attempt, attempt] : [attempt])
    assert.deepEqual(await callsOf(page, "resend"), [])
    assert.equal((await callsOf(page, "send")).length, 1)
    assert.deepEqual(errors, [])
  })
}

test("a message the other PC could not take stays in the composer with one plain line", async (t) => {
  const { page, errors } = await openConversation(t, { send: [{ ok: false, error: "pc_not_connected" }] })
  const cover = page.getByTestId("codevalanche-remote-conversation")
  const box = cover.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Hello")
  await page.getByTestId("codevalanche-remote-send").click()
  await cover.getByText("Could not reach Birou. Nothing was sent.").waitFor()
  assert.equal(await box.inputValue(), "Hello")
  assert.doesNotMatch(await cover.innerText(), /pc_not_connected/)
  // Typing again clears the line.
  await box.fill("Hello!")
  assert.equal(await cover.getByText("Could not reach Birou. Nothing was sent.").count(), 0)
  assert.deepEqual(errors, [])
})

test("a removed PC gives the local composer back", async (t) => {
  const { page, errors } = await openConversation(t, {})
  const local = page.getByRole("textbox", { name: "Local composer" })
  assert.equal(await local.count(), 0)
  await page.evaluate(() => (globalThis as any).__pcs.configure({ pcs: [] }))
  await page.clock.runFor(5500)
  await local.waitFor()
  assert.equal(await page.getByTestId("codevalanche-remote-conversation").count(), 0)
  assert.deepEqual(errors, [])
})

test("when the other PC drops, the composer gives way to one line saying when writing returns", async (t) => {
  const { page, errors } = await openConversation(t, {})
  await page.evaluate(() => {
    const pcs = (globalThis as any).__pcs
    pcs.configure({ pcs: pcs.config.pcs.map((pc: any) => pc.id === "0123456789abcdef" ? { id: pc.id, name: pc.name, state: "reconnecting", lostAt: Date.now() } : pc) })
  })
  await page.clock.runFor(5_500)
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.getByText("You can write here when Birou is connected again.").waitFor()
  assert.equal(await cover.getByRole("textbox").count(), 0)
  assert.deepEqual(errors, [])
})

test("the other PC's list says its ages in the interface language, not English letters", async (t) => {
  const { page, errors } = await open(t, "studio", { pcs: PCS, catalog: { ...CATALOG, conversations: [{ ...CATALOG.conversations[0], updatedAt: new Date(NOW - 21 * 86_400_000).toISOString() }] } })
  await page.evaluate(() => (globalThis as any).__relocalize("ro"))
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").waitFor()
  const list = await page.getByTestId("codevalanche-remote-pc-conversations").innerText()
  assert.match(list, /3 săpt\./)
  assert.doesNotMatch(list, /\b3w\b/)
  assert.deepEqual(errors, [])
})

test("with no other PC paired the picker is not there", async (t) => {
  const { page, errors } = await open(t, "studio", { pcs: [] })
  await page.getByText("LOCAL LIST").waitFor()
  await page.waitForFunction(() => (globalThis as any).__pcs.calls.some((call: any[]) => call[0] === "list"))
  await page.clock.runFor(500)
  assert.equal(await page.getByTestId("codevalanche-remote-pc-picker").count(), 0)
  assert.deepEqual(errors, [])
})

test("a refusal after Send again restores the prompt and keeps the newer draft", async (t) => {
  const { page, errors } = await openConversation(t, {
    send: [{ ok: false, error: "pc_command_unsent", commandId: "cmd_123456789" }],
    resend: [{ ok: false, error: "pc_command_refused", commandId: "cmd_123456789" }],
  })
  const box = page.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Previous")
  await box.press("Enter")
  const resend = page.getByRole("button", { name: "Send again" })
  await resend.waitFor()
  await box.fill("Newer")
  await resend.click()
  await page.getByTestId("codevalanche-remote-note").waitFor()
  assert.equal(await box.inputValue(), "Previous\nNewer")
  assert.deepEqual(await callsOf(page, "resend"), [["resend", "0123456789abcdef", "cmd_123456789"]])
  assert.deepEqual(errors, [])
})

test("a refused Stop keeps following the run and prevents a second send", async (t) => {
  const { page, errors } = await openConversation(t, {
    send: [{ ok: true, commandId: "cmd_111111111", replayed: false, runId: "run_1" }],
    stopResult: { ok: false, error: "pc_command_refused", commandId: "cmd_222222222" },
  })
  const box = page.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Start")
  await box.press("Enter")
  const stop = page.getByTestId("codevalanche-remote-stop")
  await stop.click()
  await page.getByTestId("codevalanche-remote-note").waitFor()
  assert.equal(await stop.count(), 1)
  await box.fill("Another")
  await box.press("Enter")
  assert.equal((await callsOf(page, "send")).length, 1)
  assert.deepEqual(errors, [])
})

test("a Stop whose answer was lost says it is unconfirmed, not that nothing was sent", async (t) => {
  const { page, errors } = await openConversation(t, {
    send: [{ ok: true, commandId: "cmd_111111111", replayed: false, runId: "run_1" }],
    stopResult: { ok: false, error: "pc_command_unsent", commandId: "cmd_222222222" },
  })
  const box = page.getByRole("textbox", { name: "Message the agent on Birou" })
  await box.fill("Start")
  await box.press("Enter")
  await page.getByTestId("codevalanche-remote-stop").click()
  await expect(page.getByTestId("codevalanche-remote-note")).toHaveText("Stop unconfirmed on Birou. Check before trying again.")
  assert.deepEqual(errors, [])
})

test("the other PC's run-status sentence reads in this PC's language, in the conversation and on its card", async (t) => {
  const unanswered = "The run ended without producing an answer. Try again."
  const catalog = { ...CATALOG, conversations: [{ ...CATALOG.conversations[0], messages: [
    { id: "m1", role: "user", body: "Reply with the single word: ok" },
    { id: "m2", role: "assistant", body: unanswered },
  ] }] }
  const { page, errors } = await open(t, "studio", { pcs: PCS, catalog })
  await page.evaluate(() => (globalThis as any).__relocalize("ro"))
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").waitFor()
  const card = await page.getByTestId("sidebar-card-recap").innerText()
  assert.equal(card, "Rularea s-a încheiat fără un răspuns. Încearcă din nou.")
  await page.getByText("Fix the parser").click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.waitFor()
  const shown = await cover.innerText()
  assert.match(shown, /Rularea s-a încheiat fără un răspuns\. Încearcă din nou\./)
  assert.doesNotMatch(shown, /without producing an answer/)
  // The person's own words are never reworded.
  assert.match(shown, /Reply with the single word: ok/)
  assert.deepEqual(errors, [])
})

/** The few layout utilities the chat surfaces need to scroll (no Tailwind build here). */
const LAYOUT_CSS = ".flex{display:flex}.flex-col{flex-direction:column}.flex-1{flex:1 1 0%}.min-h-0{min-height:0}.overflow-auto{overflow:auto}.overflow-hidden{overflow:hidden}.relative{position:relative}.absolute{position:absolute}.inset-0{inset:0}"

function longConversation(lastReply: string) {
  const messages: { id: string; role: string; body: string }[] = []
  for (let index = 0; index < 12; index += 1) {
    messages.push({ id: `u${index}`, role: "user", body: `Question ${index}` })
    messages.push({ id: `a${index}`, role: "assistant", body: Array.from({ length: 30 }, (_, line) => `${index}.${line}`).join("\n") })
  }
  messages.push({ id: "u-last", role: "user", body: "Write a short history of rivers." })
  messages.push({ id: "a-last", role: "assistant", body: lastReply })
  return { ...CATALOG, conversations: [{ ...CATALOG.conversations[0], messages }] }
}

test("the card shows this conversation's last reply, and the conversation opens on it", async (t) => {
  const catalog = longConversation("# The History of Rivers\n\nRivers carved the first valleys.")
  const { page, errors } = await open(t, "studio", { pcs: PCS, catalog }, LAYOUT_CSS)
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").waitFor()
  // The last reply of THIS conversation, as plain text: no markdown marker.
  assert.equal(await page.getByTestId("sidebar-card-recap").innerText(), "The History of Rivers Rivers carved the first valleys.")
  await page.getByText("Fix the parser").click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.waitFor()
  const last = cover.locator('[data-message-id="a-last"]')
  await expect(last).toBeInViewport()
  await expect(cover.locator('[data-message-id="u0"]')).not.toBeInViewport()
  const atEnd = await cover.evaluate((root) => {
    const scroller = root.querySelector(".overflow-auto") as HTMLElement
    return scroller.scrollHeight > scroller.clientHeight && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2
  })
  assert.equal(atEnd, true, "the transcript opens at its end")
  assert.deepEqual(errors, [])
})

test("a new reply read from the other PC is followed at the end, and a reader who scrolled up is left there", async (t) => {
  const { page, errors } = await open(t, "studio", { pcs: PCS, catalog: longConversation("First answer.") }, LAYOUT_CSS)
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await expect(cover.locator('[data-message-id="a-last"]')).toBeInViewport()
  const grown = longConversation("First answer.")
  grown.conversations[0].messages.push({ id: "u-next", role: "user", body: "And the oceans?" }, { id: "a-next", role: "assistant", body: "Oceans came first." })
  await page.evaluate((next) => (globalThis as any).__pcs.configure({ catalog: next }), grown)
  await page.clock.runFor(16_000)
  await expect(cover.locator('[data-message-id="a-next"]')).toBeInViewport()
  assert.equal(await page.getByTestId("sidebar-card-recap").innerText(), "Oceans came first.")
  // Scrolled up: a newer reply does not pull the reader down.
  // The browser reports a scroll on its next frame; the page knows of it only then.
  await cover.evaluate((root) => new Promise<void>((done) => {
    const list = root.querySelector(".overflow-auto") as HTMLElement
    list.addEventListener("scroll", () => done(), { once: true })
    list.scrollTop = 0
  }))
  const again = structuredClone(grown)
  again.conversations[0].messages.push({ id: "u-more", role: "user", body: "More?" }, { id: "a-more", role: "assistant", body: "That is all." })
  await page.evaluate((next) => (globalThis as any).__pcs.configure({ catalog: next }), again)
  await page.clock.runFor(16_000)
  await expect(page.getByTestId("sidebar-card-recap")).toHaveText("That is all.")
  await expect(cover.locator('[data-message-id="u0"]')).toBeInViewport()
  assert.deepEqual(errors, [])
})

test("another PC's card and conversation use this PC's own layout: full-width cards that keep their time, one centred column", async (t) => {
  const fs = await import("node:fs")
  const cardsCss = fs.readFileSync(new URL("../../app/studio-sidebar-cards.css", import.meta.url), "utf8")
  const { page, errors } = await open(t, "studio", { pcs: PCS, catalog: CATALOG }, LAYOUT_CSS + cardsCss)
  await page.getByTestId("codevalanche-remote-pc-picker").click()
  await page.getByRole("menuitemradio", { name: /Birou/ }).click()
  await page.getByText("Fix the parser").waitFor()
  const layout = await page.getByTestId("codevalanche-remote-pc-conversations").evaluate((root) => {
    const nav = root.querySelector("nav") as HTMLElement
    const card = root.querySelector("[data-testid=sidebar-conversation-card]") as HTMLElement
    return {
      nav: nav.className.split(/\s+/u),
      navPadding: getComputedStyle(nav).paddingInlineStart,
      inCards: !!card.closest(".cv-sb-cards.cv-sb-cards--compact"),
      cardWidth: card.getBoundingClientRect().width,
      navWidth: nav.clientWidth,
    }
  })
  // The classes this PC's own list uses: the card column, no inset of its own.
  assert.ok(layout.nav.includes("cv-sb"), "the list is a sidebar card list")
  assert.ok(!layout.nav.some((name) => /^px-/u.test(name)), "no extra inset narrows the cards")
  assert.equal(layout.navPadding, "0px")
  assert.equal(layout.inCards, true)
  assert.equal(layout.cardWidth, layout.navWidth, "the card spans the column, as a local card does")
  // Hovering a read-only card keeps its time: there is no Pin or ⋯ to make room for.
  const card = page.getByTestId("sidebar-conversation-card")
  await card.hover()
  assert.equal(await page.getByTestId("conversation-row-status").evaluate((slot) => getComputedStyle(slot).visibility), "visible")
  await card.click()
  const cover = page.getByTestId("codevalanche-remote-conversation")
  await cover.waitFor()
  const columns = await cover.evaluate((root) => {
    const transcriptColumn = (root.querySelector(".overflow-auto") as HTMLElement).firstElementChild as HTMLElement
    const composerArea = root.querySelector("[data-testid=codevalanche-remote-composer-area]") as HTMLElement
    const column = (element: HTMLElement) => element.className.split(/\s+/u).filter((name) => name === "mx-auto" || name.startsWith("w-[") || name.startsWith("max-w-[") || name.startsWith("sm:w-["))
    return { transcript: column(transcriptColumn), composer: column(composerArea), composerPadding: composerArea.className.split(/\s+/u).filter((name) => /^px-/u.test(name)) }
  })
  // The answer and the composer under it share the transcript's (and the local chat's) centred column.
  assert.ok(columns.transcript.length >= 3, "the transcript has its centred column")
  assert.deepEqual(columns.composer, columns.transcript)
  assert.deepEqual(columns.composerPadding, [])
  assert.deepEqual(errors, [])
})
