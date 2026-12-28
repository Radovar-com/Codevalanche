import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a device status the stream garbles is told as a lost connection and does not replace the good one", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"; import { createRoot } from "react-dom/client";
    import { useCodevalancheAndroidDevice } from "@/app/studio/_components/useCodevalancheAndroidDevice";
    const imageId = "system-images;android-35;google_apis;x86_64";
    window.fetch = async () => Response.json({ ok: true, status: { phase: "running", imageId, device: "emulator-5554",
      agentUsing: false, agentSeq: 1, mobileProject: true, sdkRoot: "/sdk", images: [{ id: imageId, api: 35, abi: "x86_64" }] } });
    window.EventSource = class extends EventTarget {
      static OPEN = 1; static CLOSED = 2; readyState = 1;
      constructor() { super(); window.__stream = this; } close() { this.readyState = 2; }
    };
    window.__say = data => window.__stream.dispatchEvent(new MessageEvent("status", { data: JSON.stringify(data) }));
    function App() { const device = useCodevalancheAndroidDevice("w1", "c1");
      return <output data-testid="device">{[String(device.status.phase), String(device.status.agentSeq), device.status.images?.length, device.error ?? "none"].join(" ")}</output>; }
    createRoot(document.getElementById("root")).render(<App />); window.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.waitForFunction(() => Boolean((window as any).__stream))
  const say = async (data: unknown, shown: string) => {
    await page.evaluate(data => (window as any).__say(data), data)
    await page.waitForFunction(shown => document.querySelector("[data-testid=device]")?.textContent === shown, shown, { timeout: 5_000 })
  }
  // The engine's own short status, without images or project kind.
  await say({ phase: "running", device: "emulator-5554", agentUsing: true, agentSeq: 2 }, "running 2 1 none")
  await say({ phase: 7, agentSeq: "3" }, "running 2 1 transport")
  assert.deepEqual(errors, [])
})
