/**
 * The connected-services rows of a conversation when a later read fails. Real
 * hook and rows; the network answers as
 * codevalanche-ai-connections/src/services/history.rs does: `{ ok, actions, available }`,
 * or 400 `service_history_unavailable`.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a failed refresh keeps what the agent already did, says it could not check, and offers no service", async (t) => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"; import { createRoot } from "react-dom/client";
    import { useConnectedServiceConversation } from "@/app/studio/_components/useConnectedServiceConversation";
    import { ConnectedServiceConversation } from "@/app/studio/_components/ConnectedServiceConversation";
    window.__down = false; window.__reads = 0;
    const row = { id: "act-1", service: "supabase", operation: "read", target: "Primary DB", outcome: "success", at: "2026-12-20T10:10:00.000Z" };
    window.fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      if (!url.pathname.endsWith("/connected-services")) return Response.json({ ok: false }, { status: 404 });
      window.__reads += 1;
      if (window.__down) return Response.json({ ok: false, error: "service_history_unavailable" }, { status: 400 });
      return Response.json({ ok: true, actions: url.searchParams.get("conversationId") === "one" ? [row] : [], available: ["supabase"] });
    };
    function App() {
      const [conversation, setConversation] = React.useState("one"); window.__open = setConversation;
      const services = useConnectedServiceConversation("w1", conversation, true);
      return <><output data-testid="state">{JSON.stringify([services.actions.map(a => a.target), services.available, services.failed])}</output>
        <ConnectedServiceConversation {...services} workspaceId="w1" /></>;
    }
    createRoot(document.getElementById("root")).render(<App />); window.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const reads = () => page.evaluate(() => (window as any).__reads as number)
  // Two more reads asked: the first of them is answered by then.
  const state = async () => {
    const from = await reads()
    for (let second = 0; second < 60 && await reads() < from + 2; second += 1) await page.clock.runFor(1_000)
    assert.ok(await reads() >= from + 2, "the conversation kept reading")
    return JSON.parse(await page.getByTestId("state").innerText())
  }
  assert.deepEqual(await state(), [["Primary DB"], ["supabase"], false])
  await page.evaluate(() => { (window as any).__down = true })
  assert.deepEqual(await state(), [["Primary DB"], [], true])
  assert.equal(await page.getByText("Primary DB").count() > 0, true, "the row is still on screen")
  await page.evaluate(() => (window as any).__open("two"))
  assert.deepEqual(await state(), [[], [], true], "never another conversation's rows")
  await page.evaluate(() => { (window as any).__down = false; (window as any).__open("one") })
  assert.deepEqual(await state(), [["Primary DB"], ["supabase"], false])
  assert.deepEqual(errors, [])
})
