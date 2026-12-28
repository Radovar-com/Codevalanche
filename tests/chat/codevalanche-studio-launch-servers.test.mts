/**
 * Owner, 23 Dec 2026: clicking a "Not running" server on the Browser's start
 * page starts it. Before, the click only opened its address, and Edge answered
 * "can't reach this page". Proven here:
 *   - what launch.json's command becomes, run by a real shell;
 *   - the start page itself, mounted in Chromium over a fake host: a click
 *     starts the project's command in a Terminal shell of the conversation,
 *     says it is starting, opens the page once the port answers, and Stop
 *     closes that shell; a server that ends early says why, and no page opens;
 *   - a running server opens as before, and nothing starts without a click.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  buildCodevalancheStudioLaunchLine,
  readCodevalancheStudioLaunchCommand,
  readCodevalancheStudioLaunchFailure,
  resolveCodevalancheStudioLaunchFolder,
} from "../../app/studio/_components/codevalancheStudioLaunchCommand.ts"
import { CODEVALANCHE_ICON_STUB, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const HARD_ARGUMENTS = ["two words", "it's", "\u2019; echo no", "$HOME `x` $(x)", 'say "hi"', "back\\slash\\", "a;b|c&d", "", "%PATH%", "!x"]

/** Runs the typed line in a real shell; the program prints what it received. */
async function runLine(t: TestContext, shell: string, kind: string, executable = process.execPath) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "launch line "))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const script = path.join(folder, "print it.cjs")
  await fs.writeFile(script, "console.log('GOT'+JSON.stringify([process.argv.slice(2),process.env.PORT,process.env.MODE]));process.exit(7)")
  const command = readCodevalancheStudioLaunchCommand({ runtimeExecutable: executable, runtimeArgs: [script, ...HARD_ARGUMENTS], env: { MODE: "it's \"x\" $y" } }, 4003)
  const line = buildCodevalancheStudioLaunchLine(command!, kind)!
  // Windows PowerShell 5.1 hands arguments on the old way; PowerShell 7 can be asked to.
  const typed = kind === "powershell" ? `$PSNativeCommandArgumentPassing='Legacy'; ${line}` : line
  const args = kind === "powershell" ? ["-NoProfile", "-Command", typed] : ["-c", typed]
  return spawnSync(shell, args, { encoding: "utf8" })
}

function assertDelivered(result: Awaited<ReturnType<typeof runLine>>) {
  const got = /GOT(\[.*\])/u.exec(result.stdout)
  assert.ok(got, result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(got[1]!), [HARD_ARGUMENTS, "4003", "it's \"x\" $y"])
  assert.equal(result.status, 7, "the shell ends with the server's own code")
}

const posixShell = process.platform === "win32" ? null : "/bin/bash"
test("bash hands the command over exactly as launch.json wrote it", { skip: posixShell ? false : "no bash here" }, async (t) => {
  assertDelivered(await runLine(t, posixShell!, "bash"))
})

const powerShell = ["powershell.exe", "pwsh"].find((name) => spawnSync(name, ["-NoProfile", "-Command", "exit 0"]).status === 0)
test("PowerShell hands the command over exactly, and a missing program ends the shell", { skip: powerShell ? false : "no PowerShell here" }, async (t) => {
  assertDelivered(await runLine(t, powerShell!, "powershell"))
  const missing = await runLine(t, powerShell!, "powershell", "no-such-program-4003")
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /no-such-program-4003/u)
})

test("only a command that can be typed as shown is started", () => {
  const read = (configuration: Record<string, unknown>) => readCodevalancheStudioLaunchCommand(configuration, 4003)
  assert.equal(read({ runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] })?.display, "npm run dev")
  assert.equal(read({ program: "server.js", args: ["--verbose"] })?.display, "node server.js --verbose")
  assert.equal(read({ runtimeExecutable: "npm", env: { MODE: "x" } })?.display, "MODE=x npm")
  for (const refused of [
    {}, { url: "http://localhost:4003" }, { runtimeExecutable: "npm", runtimeArgs: "run dev" },
    { runtimeExecutable: "npm\r\ncalc" }, { runtimeExecutable: "npm", runtimeArgs: ["dev\u202Eexe"] },
    { runtimeExecutable: "npm", env: { "A;calc": "1" } }, { runtimeExecutable: "npm", runtimeArgs: ["x".repeat(3000)] },
  ]) assert.equal(read(refused), null, JSON.stringify(refused).slice(0, 80))
  assert.equal(buildCodevalancheStudioLaunchLine(read({ runtimeExecutable: "npm" })!, "cmd"), null)
})

test("the folder is asked for below the project", () => {
  assert.equal(resolveCodevalancheStudioLaunchFolder(null, "C:\\work"), undefined)
  assert.equal(resolveCodevalancheStudioLaunchFolder("apps/web", "C:\\work\\"), "C:\\work\\apps/web")
  assert.equal(resolveCodevalancheStudioLaunchFolder("${workspaceFolder}/web", "/work"), "/work/web")
})

test("the failure shown is the server's own first error, never the typed line", () => {
  const typed = "Clear-Host; $code=1; try { & (Get-Command 'npm' -ErrorAction Stop) 'run' 'dev' } catch { }"
  assert.equal(readCodevalancheStudioLaunchFailure(`PS> ${typed}\r\n\u001b[2J\u001b[Hnpm error code ENOENT\r\n\u001b[31mnpm error Missing script: "dev"\u001b[0m\r\nnpm error A complete log of this run\r\n`, typed), 'npm error Missing script: "dev"')
  assert.equal(readCodevalancheStudioLaunchFailure("$code=1; try { & (Get-Command 'npm' -ErrorAction\r\nStop) 'run' 'dev' }\r\nbye\r\n", typed), "bye")
  assert.equal(readCodevalancheStudioLaunchFailure("", typed), null)
  // A login shell on Linux says goodbye after the reason.
  assert.equal(readCodevalancheStudioLaunchFailure("\u001b[2Jenv: \u2018vitee\u2019: No such file or directory\r\nlogout\r\n", typed), "env: \u2018vitee\u2019: No such file or directory")
  assert.equal(readCodevalancheStudioLaunchFailure("\u001b[2JPort 3000 is taken\r\nlogout\r\n", typed), "Port 3000 is taken")
})

type HomeState = { calls: unknown[][]; opened: string[] }

let homeBundle: Promise<string> | undefined
async function mountHome(t: TestContext) {
  homeBundle ??= buildCodevalancheChromiumBundle({
    entry: HOME_ENTRY,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioBrowserPanelModel": "exports.isCodevalancheStudioHttpBrowserUrl = (url) => /^https?:/u.test(url);",
      "app/studio/_components/CodevalancheVisualProof": "exports.CodevalancheVisualProofOption = () => null;",
      "app/studio/_components/codevalancheStudioWorkspacePreviewRefresh": "exports.requestCodevalancheStudioWorkspacePreviewRefresh = () => {};",
    },
  })
  const { page } = await openCodevalancheChromiumBundle(t, await homeBundle)
  const state = () => page.evaluate(() => (globalThis as unknown as { __home: { read(): HomeState } }).__home.read())
  const set = (change: Record<string, unknown>) => page.evaluate((value) => (globalThis as unknown as { __home: { set(value: unknown): void } }).__home.set(value), change)
  const rows = page.getByTestId("codevalanche-browser-launch-server-row")
  await rows.first().waitFor()
  return { page, state, set, rows }
}

test("a click starts the server in the project's Terminal, opens its page when it answers, and Stop ends it", async (t) => {
  const { page, state, set, rows } = await mountHome(t)
  const card = rows.filter({ hasText: "Shop 4003" })
  assert.deepEqual((await state()).calls, [], "nothing starts without a click")
  const shown = await card.innerText()

  await card.click()
  assert.deepEqual((await state()).opened, [], "the click does not open an address nobody answers on")
  assert.match(shown, /npm run dev · localhost:4003/u, "the command was on the card before the click")
  await page.getByText("Starting…").waitFor({ timeout: 5_000 })
  await card.click()
  await page.waitForFunction(() => (globalThis as unknown as { __home: { read(): HomeState } }).__home.read().calls.some((call) => call[0] === "write"))
  let now = await state()
  assert.deepEqual(now.opened, [], "no page is opened on a server that does not answer yet")
  assert.deepEqual(now.calls.map((call) => call[0]), ["plan", "start", "write"], "a second click starts nothing more")
  assert.deepEqual(now.calls[0]![1], { workspaceRoot: "C:\\shop", workspaceId: "w1", cwd: "C:\\shop\\web" })
  assert.match(String(now.calls[2]![2]), /'npm'.*'run' 'dev'.*exit \$code\r$/u)
  assert.equal(await page.evaluate(() => (globalThis as unknown as { __home: { owner(id: string): string | null } }).__home.owner("s1")), "w1\u0000c1", "the shell is the conversation's, so its Terminal shows it")

  await set({ answering: [4003, 4005] })
  await page.waitForFunction(() => (globalThis as unknown as { __home: { read(): HomeState } }).__home.read().opened.length > 0)
  assert.deepEqual((await state()).opened, ["http://localhost:4003/"])

  await page.getByRole("button", { name: "Stop Shop 4003" }).click()
  await page.getByRole("button", { name: "Stop Shop 4003" }).waitFor({ state: "detached" })
  now = await state()
  assert.deepEqual(now.calls.at(-1), ["close", "s1"])
})

test("a server that ends early says why on its card and opens no page; the next click tries again", async (t) => {
  const { page, state, set, rows } = await mountHome(t)
  const card = rows.filter({ hasText: "Shop 4003" })
  await card.click()
  await page.waitForFunction(() => (globalThis as unknown as { __home: { read(): HomeState } }).__home.read().calls.some((call) => call[0] === "write"))
  await set({ end: "s1", output: '\u001b[2J\u001b[Hnpm error Missing script: "dev"\r\n' })
  await page.getByTestId("codevalanche-browser-launch-server-failure").waitFor()
  assert.equal(await page.getByTestId("codevalanche-browser-launch-server-failure").innerText(), 'The server stopped before its page could open. npm error Missing script: "dev"')
  assert.deepEqual((await state()).opened, [])
  await card.click()
  await page.waitForFunction(() => (globalThis as unknown as { __home: { read(): HomeState } }).__home.read().calls.filter((call) => call[0] === "start").length === 2)
})

test("a running server opens as before; a card without a command in launch.json says so", async (t) => {
  const { page, state, rows } = await mountHome(t)
  await rows.filter({ hasText: "Shop 4005" }).click()
  assert.deepEqual(await state(), { calls: [], opened: ["http://localhost:4005/"] })
  await rows.filter({ hasText: "Attached" }).click()
  await page.getByText("launch.json does not say how to start this server.").waitFor()
  assert.deepEqual((await state()).calls, [])
})

const HOME_ENTRY = `
  globalThis.process = globalThis.process || { env: {} };
  globalThis.process.env.NODE_ENV = "development";
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { CodevalancheStudioBrowserLocalServersHome: Home } = require("@/app/studio/_components/CodevalancheStudioBrowserLocalServersHome");
  const { codevalancheStudioTerminalShellOwners: owners } = require("@/app/studio/_components/codevalancheStudioTerminalShellOwners");
  const ptyFacts = require("@/tests/_helpers/codevalanchePtyReplies.ts");
  const calls = [], opened = [], plans = new Map(), live = new Map(), ended = [];
  let answering = [4005], output = "", next = 1;
  const listeners = new Set();
  const npm = { runtimeExecutable: "npm", runtimeArgs: ["run", "dev"] };
  const launch = { configurations: [
    { name: "Shop 4003", ...npm, port: 4003, cwd: "web" }, { name: "Shop 4005", ...npm, port: 4005 }, { name: "Attached", port: 4006 },
  ] };
  globalThis.fetch = async (request) => {
    const url = new URL(typeof request === "string" ? request : request.url, "http://studio.test");
    const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith("/files")) return json({ content: JSON.stringify(launch) });
    if (url.pathname.endsWith("/browser-reachability")) {
      const origin = url.searchParams.get("url");
      return json({ ok: true, origin, reachable: answering.includes(Number(new URL(origin).port)) });
    }
    return json({ ok: true, servers: [] });
  };
  globalThis.codevalancheDesktop = { platform: "win32", pty: {
    async plan(request) { calls.push(["plan", request]); const sessionId = "s" + next++; plans.set(sessionId, request); return { ok: true, sessionId, plan: ptyFacts.plan(request) }; },
    async start(request) { calls.push(["start", request.sessionId]); live.set(request.sessionId, ptyFacts.live(request.sessionId, plans.get(request.sessionId)));
      setTimeout(() => listeners.forEach((fn) => fn({ type: "data", sessionId: request.sessionId, data: "PS> ", fromOffset: 0, toOffset: 4, drops: null })), 20);
      return ptyFacts.start(request.sessionId); },
    async write(sessionId, data) { calls.push(["write", sessionId, data]); return { ok: true }; },
    async resize(id, cols, rows) { return { ok: true, cols, rows }; }, async interrupt() { return { ok: true, escalated: false }; },
    async close(sessionId) { calls.push(["close", sessionId]); if (live.has(sessionId)) ended.push(ptyFacts.ended(live.get(sessionId), null, true)); live.delete(sessionId); return ptyFacts.closed(sessionId); },
    async list() { return { ok: true, sessions: [...live.values()], ended, supportsBoundedReplay: true }; },
    async replay(sessionId, fromOffset, maxBytes) {
      // Like the host: a bound is only for a live shell; an ended one is served whole.
      return ptyFacts.replay(fromOffset, output, maxBytes !== undefined && !live.has(sessionId)); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  } };
  globalThis.__home = {
    read: () => ({ calls, opened }),
    owner: (id) => owners.ownerOf(id),
    set(change) {
      if (change.answering) answering = change.answering;
      if (change.output) output = change.output;
      if (change.end) { ended.push(ptyFacts.ended(live.get(change.end), 1, false, new TextEncoder().encode(output).length)); live.delete(change.end); }
    },
  };
  createRoot(document.getElementById("root")).render(React.createElement(Home, {
    workspaceId: "w1", workspaceRoot: "C:\\\\shop", conversationId: "c1", previewSession: null,
    onOpenUrl: (url) => opened.push(url), onOpenPreviewTab: () => {},
  }));
  globalThis.__ready = true;
`
