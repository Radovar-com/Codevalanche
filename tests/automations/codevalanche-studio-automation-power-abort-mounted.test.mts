import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"
import { createCodevalancheStudioBackgroundReads } from "../../lib/ui/codevalancheStudioBackgroundReads.ts"

const runtimeRequire = createRequire(import.meta.url)
const HOOK_PATH = path.join(process.cwd(), "app/studio/_components/useCodevalancheStudioAutomationPowerActivity.ts")

test("automation power polling shares a two-read budget and cancels queued roots on replacement", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })

  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length > 0)
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.read()), {
    active: 2,
    aborted: 0,
    maxActive: 2,
    started: ["a1", "a2"],
  })

  await page.evaluate(() => globalThis.__automationAbortHarness.changeRoots())
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().aborted >= 2
    && globalThis.__automationAbortHarness.read().started.length >= 4)
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.read()), {
    active: 2,
    aborted: 2,
    maxActive: 2,
    started: ["a1", "a2", "b1", "b2"],
  }, "the replacement generation must start only after all old workers observe abort")

  await page.evaluate(() => globalThis.__automationAbortHarness.unmount())
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().active === 0)
  const settled = await page.evaluate(() => globalThis.__automationAbortHarness.read())
  assert.equal(settled.active, 0)
  assert.equal(settled.aborted, 4)
  assert.equal(settled.maxActive, 2)
  assert.deepEqual(pageErrors, [])
})

async function buildBrowserBundle(deferAbort = false): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler, hook, backgroundReads] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
    compile(HOOK_PATH),
    compile(path.join(process.cwd(), "lib/ui/codevalancheStudioBackgroundReads.ts")),
  ])
  const modules: Record<string, string> = {
    "./codevalancheRunStreamSeatPlan.ts": await compile(path.join(process.cwd(), "lib/client-runtime/codevalancheRunStreamSeatPlan.ts")),
    "../../client-runtime/codevalancheRunStreamSeats.ts": await compile(path.join(process.cwd(), "lib/client-runtime/codevalancheRunStreamSeats.ts")),
    "@/lib/desktop/notifications/stateNotificationClient": await compile(path.join(process.cwd(), "lib/desktop/notifications/stateNotificationClient.ts")),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    hook,
    "@/lib/ui/codevalancheStudioBackgroundReads": backgroundReads,
    "@/lib/desktop/codevalancheDesktopPowerSources": await compile(path.join(process.cwd(), "lib/desktop/codevalancheDesktopPowerSources.ts")),
    "./useCodevalancheDesktopPowerActivity": "exports.useCodevalancheDesktopPowerActivities = claims => { globalThis.__powerClaims = claims; };",
    // The scheduler's heartbeat names a run, so each round goes on to the
    // per-project reads this suite is about. It resolves at once and is not
    // one of the reads the counters below track.
    "./codevalancheStudioAutomationsData": `
      exports.fetchCodevalancheStudioAutomationSchedulerHealth = () => Promise.resolve({
        ok: true,
        health: { schedulerAlive: true, lastTickAt: null, lastTickFired: 0, lastTickSkipped: 0, runningCount: 1, runningRunIds: ["live"] },
      });
      let active = 0;
      let aborted = 0;
      let maxActive = 0;
      const started = [];
      const pending = [];
      exports.fetchCodevalancheStudioAutomations = ({ workspaceRoot, signal }) => new Promise((resolve, reject) => {
        started.push(workspaceRoot);
        if (signal?.aborted) { aborted += 1; resolve({ ok: false, items: [] }); return; }
        active += 1;
        maxActive = Math.max(maxActive, active);
        let settled = false;
        const finish = (fail = false, runId = null) => {
          if (settled) return;
          settled = true;
          active -= 1;
          if (fail) reject(new Error('read failed'));
          else resolve({ ok: true, items: runId ? [{ running: true, runningRunId: runId }] : [] });
        };
        pending.push(finish);
        signal?.addEventListener("abort", () => {
          if (settled) return;
          aborted += 1;
          if (!${deferAbort}) finish();
        }, { once: true });
      });
      exports.__settle = (index, fail, runId) => pending[index](fail, runId);
      exports.__read = () => ({ active, aborted, maxActive, started: [...started] });
    `,
    entry: compileEntry(),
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
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected automation abort dependency: " + id);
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

function compileEntry(): string {
  return ts.transpileModule(`
    import React, { useState } from "react";
    import { unstable_IdlePriority, unstable_scheduleCallback } from "scheduler";
    import { createRoot } from "react-dom/client";
    import { useCodevalancheStudioAutomationPowerActivity } from "hook";
    import { __read, __settle } from "./codevalancheStudioAutomationsData";
    let changeRoots;
    function App() {
      const [roots, setRoots] = useState(["a1", "a2", "a3", "a4"]);
      changeRoots = () => setRoots(["b1", "b2", "b3", "b4"]);
      useCodevalancheStudioAutomationPowerActivity(roots);
      return null;
    }
    const root = createRoot(document.getElementById("root"));
    root.render(React.createElement(App));
    globalThis.__automationAbortHarness = {
      afterWork: () => new Promise(resolve => unstable_scheduleCallback(unstable_IdlePriority, resolve)),
      read: __read,
      settle: __settle,
      claims: () => globalThis.__powerClaims,
      poll: () => document.dispatchEvent(new Event("visibilitychange")),
      changeRoots: () => changeRoots(),
      unmount: () => root.unmount(),
    };
  `, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "automation-abort-entry.ts",
  }).outputText
}

declare global {
  var __automationAbortHarness: {
    afterWork(): Promise<void>
    read(): { active: number; aborted: number; maxActive: number; started: string[] }
    settle(index: number, fail?: boolean, runId?: string): void
    claims(): { kind: string; workId: string }[]
    poll(): void
    changeRoots(): void
    unmount(): void
  }
}


test("a failed automation worker does not admit another round while its siblings still read", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length === 2)
  await page.evaluate(() => globalThis.__automationAbortHarness.settle(0, true))
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length >= 3)
  await page.evaluate(() => globalThis.__automationAbortHarness.poll())
  await page.evaluate(() => globalThis.__automationAbortHarness.afterWork())
  await page.evaluate(() => { globalThis.__automationAbortHarness.settle(1); globalThis.__automationAbortHarness.settle(2) })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length >= 4)
  await page.evaluate(() => globalThis.__automationAbortHarness.settle(3))
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().active === 0)
  await page.evaluate(() => globalThis.__automationAbortHarness.afterWork())
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.read().started), ['a1','a2','a3','a4'])
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.claims()), [])
})

test("automation replacement waits for deferred abort and ignores old running claims", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle(true) })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length === 2)
  await page.evaluate(() => globalThis.__automationAbortHarness.changeRoots())
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().aborted >= 2)
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.read().started), ['a1','a2'])
  await page.evaluate(() => { globalThis.__automationAbortHarness.settle(0, false, 'obsolete'); globalThis.__automationAbortHarness.settle(1, false, 'obsolete') })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length >= 4)
  await page.evaluate(() => globalThis.__automationAbortHarness.afterWork())
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.claims()), [])
  await page.evaluate(() => { globalThis.__automationAbortHarness.settle(2, false, 'fresh'); globalThis.__automationAbortHarness.settle(3) })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().started.length >= 6)
  await page.evaluate(() => { globalThis.__automationAbortHarness.settle(4); globalThis.__automationAbortHarness.settle(5) })
  await page.waitForFunction(() => globalThis.__automationAbortHarness.read().active === 0)
  await page.evaluate(() => globalThis.__automationAbortHarness.afterWork())
  assert.deepEqual(await page.evaluate(() => globalThis.__automationAbortHarness.claims()), [{ kind:'automation_run',workId:'automation:fresh' }])
  assert.equal(await page.evaluate(() => globalThis.__automationAbortHarness.read().maxActive), 2)
})

test("background queue removes cancelled pending reads and recovers slots after synchronous failure", async () => {
  const { run } = createCodevalancheStudioBackgroundReads()
  let release!: () => void
  const held = run(() => new Promise<void>(resolve => { release = resolve }))
  const failed = run(() => { throw new Error('sync failure') })
  const controller = new AbortController()
  let cancelledStarted = false
  const cancelled = run(async () => { cancelledStarted = true }, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { name:'AbortError' })
  await assert.rejects(failed, /sync failure/)
  assert.equal(cancelledStarted, false)
  assert.equal(await run(async () => 'foreground-independent-slot'), 'foreground-independent-slot')
  release(); await held
})
