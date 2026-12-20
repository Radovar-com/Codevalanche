// Settings > AI Providers > Codex > Windows sandbox (owner, 19 Oct 2026): the
// row reads Codex's own status, offers ONE enabled button until the setup is
// done, and that button posts the setup action Codex itself runs (Windows then
// shows its UAC prompt). The fetch is a page-side fake: no Codex, no UAC.
import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const LOCALIZATION_STUB = `const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=(key)=>typeof copy[key]==="string"?copy[key]:key;`

async function mountRow(t: test.TestContext, getBody: unknown, postBody: unknown) {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheSettingsLocalization": LOCALIZATION_STUB },
    entry: `import React from "react";import {createRoot} from "react-dom/client";import {flushSync} from "react-dom";
    import { unstable_IdlePriority, unstable_scheduleCallback } from "scheduler";
    import {CodexWindowsSandboxRow} from "@/app/studio/settings/_components/CodexWindowsSandboxRow";
    window.__calls=[];let release;window.__release=()=>release&&release();
    const fetchImpl=async(url,init)=>{window.__calls.push({url,method:init?.method,body:init?.body??null});
      if(init?.method==="POST"){await new Promise(r=>{release=r});return new Response(JSON.stringify(${JSON.stringify(postBody)}))}
      const response = new Response(JSON.stringify(${JSON.stringify(getBody)}));
      const readJson = response.json.bind(response);
      response.json = async () => { const body = await readJson(); window.__sandboxStatusRead = true; return body; };
      return response};
    window.__afterSandboxWork = () => new Promise(resolve => unstable_scheduleCallback(unstable_IdlePriority, resolve));
    flushSync(()=>createRoot(document.getElementById("root")).render(<main><CodexWindowsSandboxRow fetchImpl={fetchImpl}/></main>));window.__ready=true;`,
  })
  return openCodevalancheChromiumBundle(t, script)
}

const EN = CODEVALANCHE_SETTINGS_MESSAGES_EN as Record<string, string>

test("not set up: one enabled Set up button runs Codex's own setup, then the row says it is set up", async (t) => {
  const { page, errors } = await mountRow(t,
    { ok: true, supported: true, status: { mode: null, readiness: "notConfigured", state: "setupNeeded" } },
    { ok: true, status: { mode: "elevated", readiness: "ready", state: "ready" } })
  const row = page.getByTestId("codevalanche-codex-windows-sandbox")
  await row.waitFor()
  assert.equal(await row.getAttribute("data-state"), "setupNeeded")
  assert.match(await row.innerText(), new RegExp(EN["settings.codexWindowsSandbox.setupNeeded"]!.slice(0, 30)))
  const button = row.getByRole("button", { name: EN["settings.codexWindowsSandbox.setUp"] })
  assert.equal(await button.isEnabled(), true)
  await button.click()
  await page.getByText(EN["settings.codexWindowsSandbox.waiting"]!).waitFor()
  assert.equal(await row.getByRole("button").count(), 0, "while Windows asks, there is no button at all (never a disabled one)")
  await page.evaluate(() => (window as unknown as { __release(): void }).__release())
  await page.waitForFunction(() => document.querySelector("[data-testid=codevalanche-codex-windows-sandbox]")?.getAttribute("data-state") === "ready")
  assert.equal(await row.getByRole("button").count(), 0)
  assert.match(await row.innerText(), new RegExp(EN["settings.codexWindowsSandbox.ready"]!.slice(0, 10)))
  const calls = await page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls)
  assert.deepEqual(calls, [
    { url: "/api/codevalanche-desktop/codex/windows-sandbox", method: "GET", body: null },
    { url: "/api/codevalanche-desktop/codex/windows-sandbox", method: "POST", body: JSON.stringify({ action: "setup" }) },
  ])
  assert.deepEqual(errors, [])
})

test("a declined or failed setup says so and keeps the button", async (t) => {
  const { page, errors } = await mountRow(t,
    { ok: true, supported: true, status: { mode: "elevated", readiness: "updateRequired", state: "updateNeeded" } },
    { ok: false, error: "orchestrator_helper_launch_canceled" })
  const row = page.getByTestId("codevalanche-codex-windows-sandbox")
  await row.waitFor()
  const button = row.getByRole("button", { name: EN["settings.codexWindowsSandbox.update"] })
  await button.click()
  await page.evaluate(() => (window as unknown as { __release(): void }).__release())
  await row.getByRole("alert").waitFor()
  assert.equal(await row.getByRole("alert").innerText(), EN["settings.codexWindowsSandbox.failed"])
  assert.equal(await button.isEnabled(), true)
  assert.deepEqual(errors, [])
})

type SandboxState = "setupNeeded" | "updateNeeded" | "ready"
type SandboxFixtureState = SandboxState | "unsupported"
const ids = ["cvconn_00000001-0000-4000-8000-000000000001", "cvconn_00000002-0000-4000-8000-000000000002"] as const
const ready = { ok: true, status: { mode: "elevated", readiness: "ready", state: "ready" } }

async function mountConnections(t: test.TestContext, initialState: SandboxState = "setupNeeded") {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheSettingsLocalization": LOCALIZATION_STUB },
    entry: `import React from "react";import {createRoot} from "react-dom/client";import {flushSync} from "react-dom";
    import * as sandbox from "@/app/studio/settings/_components/CodexWindowsSandboxRow";
    import {CodevalancheDesktopSettingsSectionActivityProvider as Activity} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity";
    const ids=${JSON.stringify(ids)};
    const scope={}, pending=new Map(), statuses=new Map([[ids[0],${JSON.stringify(initialState)}]]), held=new Map(), holdNextRead=new Set();
    window.__calls=[];
    window.__setSandboxState=(id,state)=>statuses.set(id,state);
    window.__holdSandboxRead=id=>holdNextRead.add(id);
    window.__releaseSandboxRead=id=>{const release=held.get(id);held.delete(id);release()};
    window.__finish=(id,body)=>{
      if(body.ok && body.status) statuses.set(id,body.status.state);
      const release=pending.get(id);pending.delete(id);release(body);
    };
    const fetchImpl=async(url,init)=>{
      const method=init?.method;
      const id=new URL(url, location.href).searchParams.get("connectionId");
      window.__calls.push({id,method,body:init?.body??null});
      if(method==="POST") return new Response(JSON.stringify(await new Promise(resolve=>pending.set(id,resolve))));
      const state=statuses.get(id)??"setupNeeded";
      if(holdNextRead.delete(id)) await new Promise(resolve=>held.set(id,resolve));
      if(state==="unsupported") return new Response(JSON.stringify({ok:true,supported:false}));
      const readiness=state==="ready"?"ready":state==="updateNeeded"?"updateRequired":"notConfigured";
      return new Response(JSON.stringify({ok:true,supported:true,status:{mode:state==="setupNeeded"?null:"elevated",readiness,state}}));
    };
    function Settings(){
      const [id,select]=React.useState(ids[0]);
      const [active,setActive]=React.useState(true);
      const [owner]=React.useState(()=>sandbox.getCodexWindowsSandboxOwner?.(scope)??sandbox.createCodexWindowsSandboxOwner());
      return <main><button onClick={()=>select(ids[0])}>Select A</button><button onClick={()=>select(ids[1])}>Select B</button>
        <button onClick={()=>setActive(false)}>Hide section</button><button onClick={()=>setActive(true)}>Show section</button>
        <div hidden={!active}><Activity active={active}>
          <sandbox.CodexWindowsSandboxRow key={id} connectionId={id} owner={owner} fetchImpl={fetchImpl}/>
        </Activity></div></main>;
    }
    function Dialog(){
      const [open,setOpen]=React.useState(true);
      return <><button onClick={()=>setOpen(!open)}>{open?"Close settings":"Open settings"}</button>{open?<Settings/>:null}</>;
    }
    flushSync(()=>createRoot(document.getElementById("root")).render(<Dialog/>));window.__ready=true;`,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const row = page.getByTestId("codevalanche-codex-windows-sandbox")
  const button = row.getByRole("button", { name: EN["settings.codexWindowsSandbox.setUp"] })
  const calls = () => page.evaluate(() => (window as unknown as { __calls: Array<{ id: string | null; method: string; body: string | null }> }).__calls)
  const choose = (label: "A" | "B") => page.getByRole("button", { name: "Select " + label }).click()
  const finish = (id: string, body: unknown) => page.evaluate(([id, body]) =>
    (window as unknown as { __finish(id: string, body: unknown): void }).__finish(id as string, body), [id, body] as const)
  const setNativeState = (id: string, state: SandboxFixtureState) => page.evaluate(([id, state]) =>
    (window as unknown as { __setSandboxState(id: string, state: SandboxFixtureState): void }).__setSandboxState(id, state), [id, state] as const)
  const waitForState = (state: SandboxState) => page.waitForFunction(state =>
    document.querySelector("[data-testid=codevalanche-codex-windows-sandbox]")?.getAttribute("data-state") === state, state, { timeout: 2_000 })
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click()
  return { page, errors, row, button, calls, choose, finish, setNativeState, waitForState, click }
}

test("API-key sandbox setup stays on its originating connection through a selection change and retry", async (t) => {
  const { page, errors, row, button, calls, choose, finish } = await mountConnections(t)

  await button.waitFor()
  assert.deepEqual(await calls(), [{ id: ids[0], method: "GET", body: null }])
  await button.click()
  await row.getByRole("status").waitFor()
  await choose("B")
  await button.waitFor()
  assert.equal(await row.getAttribute("data-state"), "setupNeeded")
  assert.equal(await row.getByRole("status").count(), 0)
  await finish(ids[0]!, ready)
  await choose("A")
  await page.waitForFunction(() => document.querySelector("[data-testid=codevalanche-codex-windows-sandbox]")?.getAttribute("data-state") === "ready")
  await choose("B")
  await button.waitFor()
  assert.equal(await row.getAttribute("data-state"), "setupNeeded")

  for (const error of ["The operation was canceled by the user.", "setup_failed"]) {
    await button.click()
    await row.getByRole("status").waitFor()
    await finish(ids[1]!, { ok: false, error })
    await row.getByRole("alert").waitFor()
    assert.equal(await row.getByRole("alert").innerText(), EN["settings.codexWindowsSandbox.failed"])
    await button.waitFor()
  }
  await button.click()
  await row.getByRole("status").waitFor()
  await finish(ids[1]!, ready)
  await page.waitForFunction(() => document.querySelector("[data-testid=codevalanche-codex-windows-sandbox]")?.getAttribute("data-state") === "ready")
  assert.deepEqual((await calls()).filter(call => call.method === "POST"), [ids[0], ids[1], ids[1], ids[1]].map(id =>
    ({ id, method: "POST", body: JSON.stringify({ action: "setup" }) })))
  assert.deepEqual(errors, [])
})

for (const navigation of ["profile", "section"] as const) {
  for (const [initial, next] of [["setupNeeded", "ready"], ["ready", "setupNeeded"]] as const) {
    test(`sandbox readiness is recaptured from ${initial} to ${next} on ${navigation} return`, async (t) => {
      const { calls, choose, click, errors, row, setNativeState, waitForState } = await mountConnections(t, initial)
      await waitForState(initial)
      await (navigation === "profile" ? choose("B") : click("Hide section"))
      await setNativeState(ids[0], next)
      const readsBeforeReturn = (await calls()).filter(call => call.id === ids[0] && call.method === "GET").length
      await (navigation === "profile" ? choose("A") : click("Show section"))
      await waitForState(next)
      const readsAfterReturn = (await calls()).filter(call => call.id === ids[0] && call.method === "GET").length
      assert.equal(readsAfterReturn, readsBeforeReturn + 1)
      assert.equal(await row.getByRole("button").count(), next === "ready" ? 0 : 1)
      assert.deepEqual((await calls()).filter(call => call.method === "POST"), [])
      assert.deepEqual(errors, [])
    })
  }
}

test("reopening Settings during API-key sandbox setup still owns one pending POST", async (t) => {
  const { button, calls, choose, click, errors, finish, row, waitForState } = await mountConnections(t)
  await button.click()
  await row.getByRole("status").waitFor()
  await click("Close settings")
  await click("Open settings")
  await row.getByRole("status").waitFor({ timeout: 2_000 })
  assert.equal(await row.getByRole("button").count(), 0)
  assert.deepEqual((await calls()).filter(call => call.method === "POST").map(call => call.id), [ids[0]])
  await choose("B")
  await button.waitFor()
  await finish(ids[0], ready)
  await choose("A")
  await waitForState("ready")
  assert.deepEqual((await calls()).filter(call => call.method === "POST").map(call => call.id), [ids[0]])
  assert.deepEqual(errors, [])
})

for (const navigation of ["section", "dialog"] as const) {
  for (const initial of ["ready", "setupNeeded"] as const) {
    test(`sandbox support loss hides a cached ${initial} row on ${navigation} return`, async (t) => {
      const { calls, click, errors, row, setNativeState, waitForState } = await mountConnections(t, initial)
      await waitForState(initial)
      await click(navigation === "section" ? "Hide section" : "Close settings")
      await setNativeState(ids[0], "unsupported")
      await click(navigation === "section" ? "Show section" : "Open settings")
      await row.waitFor({ state: "detached", timeout: 2_000 })
      assert.deepEqual((await calls()).map(call => [call.id, call.method]), [[ids[0], "GET"], [ids[0], "GET"]])
      assert.deepEqual(errors, [])
    })
  }
}

for (const oldResponse of ["setupNeeded", "unsupported"] as const) {
  test(`a delayed ${oldResponse} sandbox GET cannot overwrite a completed setup`, async (t) => {
    const { button, calls, click, errors, finish, page, setNativeState, waitForState } = await mountConnections(t)
    await waitForState("setupNeeded")
    await click("Hide section")
    await setNativeState(ids[0], oldResponse)
    await page.evaluate(id => (window as unknown as { __holdSandboxRead(id: string): void }).__holdSandboxRead(id), ids[0])
    await click("Show section")
    await page.waitForFunction(id => (window as unknown as { __calls: Array<{ id: string; method: string }> }).__calls
      .filter(call => call.id === id && call.method === "GET").length === 2, ids[0], { timeout: 2_000 })
    await button.click()
    await finish(ids[0], ready)
    await waitForState("ready")
    await page.evaluate(async id => {
      (window as unknown as { __releaseSandboxRead(id: string): void }).__releaseSandboxRead(id)
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, ids[0])
    await waitForState("ready")
    assert.deepEqual((await calls()).filter(call => call.method === "POST").map(call => call.id), [ids[0]])
    assert.deepEqual(errors, [])
  })
}

test("off Windows (or with no answer) the row does not exist", async (t) => {
  const { page, errors } = await mountRow(t, { ok: true, supported: false }, {})
  await page.waitForFunction(() => (window as any).__sandboxStatusRead === true)
  await page.evaluate(() => (window as any).__afterSandboxWork())
  assert.equal(await page.getByTestId("codevalanche-codex-windows-sandbox").count(), 0)
  assert.deepEqual(errors, [])
})
