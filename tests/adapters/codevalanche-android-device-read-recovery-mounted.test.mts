/**
 * The Android pane's red line, on the real hook. The network answers as
 * desktop/src-tauri/src/native_route_android_device.rs does: `{ ok: true, status }`
 * or `{ ok: false, code }`.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mount(t: TestContext) {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"; import { createRoot } from "react-dom/client";
    import { useCodevalancheAndroidDevice } from "@/app/studio/_components/useCodevalancheAndroidDevice";
    window.__net = { down: false, reads: 0 };
    window.fetch = async (input, init = {}) => {
      if (init.method === "POST") return Response.json({ ok: false, code: "busy" }, { status: 409 });
      window.__net.reads += 1;
      if (window.__net.down) throw new TypeError("Failed to fetch");
      return Response.json({ ok: true, status: { phase: "idle", agentUsing: false, agentSeq: 0, mobileProject: false } });
    };
    function App() { const device = useCodevalancheAndroidDevice("w1", "c1"); window.__device = device; return <output data-testid="error">{device.error ?? "none"}</output>; }
    createRoot(document.getElementById("root")).render(<App />); window.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const reads = () => page.evaluate(() => (window as any).__net.reads as number)
  /** The line on screen once two more status reads were asked: the first of them is answered by then. */
  const afterRead = async () => {
    const from = await reads()
    for (let second = 0; second < 60 && await reads() < from + 2; second += 1) await page.clock.runFor(1_000)
    assert.ok(await reads() >= from + 2, "the pane kept reading the status")
    return page.getByTestId("error").innerText()
  }
  const down = (down: boolean) => page.evaluate((down) => { (window as any).__net.down = down }, down)
  return { page, errors, afterRead, down }
}

test("a status read that failed once stops saying the connection was lost when the next read answers", async (t) => {
  const { errors, afterRead, down } = await mount(t)
  assert.equal(await afterRead(), "none")
  await down(true)
  assert.equal(await afterRead(), "transport")
  await down(false)
  assert.equal(await afterRead(), "none")
  assert.deepEqual(errors, [])
})

test("what a Start was refused for stays through later reads, failed or not", async (t) => {
  const { page, errors, afterRead, down } = await mount(t)
  await afterRead()
  await page.evaluate(() => (window as any).__device.start())
  const refused = await afterRead()
  assert.notEqual(refused, "none")
  await down(true)
  assert.equal(await afterRead(), refused)
  await down(false)
  assert.equal(await afterRead(), refused)
  assert.deepEqual(errors, [])
})
