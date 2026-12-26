// The open account page reads its limits again every minute by itself. The engine answers that read with
// {ok:true,providers,...} (codevalanche-ai-connections/src/usage/mod.rs); while it restarts, the read is
// refused or never answered. The real card is mounted; only its fetch is replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
const connectionId = "cvconn_01234567-89ab-4cde-8123-456789abcde2"
const entry = CodevalancheConfiguredConnectionSchema.parse({
  connectionId, driverId: "codex", label: "Work", kind: "managed_account", method: "official_login", harnessId: "codex",
  profileId: "acct_00000002", legacyConnectionId: "2".repeat(32), configurationRevision: null, modelReferences: [],
  modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
  stateVector: { connectionId, providerId: "codex", configRevision: null, activationId: null, credentialRef: null,
    runtimeRevision: null, mutationState: "idle", revision: 1, observedAt: "2026-12-19T10:00:00Z", freshness: "current",
    configuration: axis("saved"), install: axis("installed"), auth: axis("unknown"), catalog: axis("not_loaded"),
    probe: axis("untested"), policy: axis("allowed"), role: axis("not_qualified"),
    credential: { saved: axis("saved"), loaded: axis("unknown") } },
})

const script = buildCodevalancheChromiumBundle({ entry: `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {bindCodevalancheDesktopModelsAuthorityProfileScope} from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
  import {AiConnectionsSubscriptionUsage} from "@/app/studio/settings/_components/AiConnectionsSubscriptionUsage"
  import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
  const pageFetch=window.fetch.bind(window)
  window.fetch=(url,init)=>String(url).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init)
  bindCodevalancheDesktopModelsAuthorityProfileScope("fixture")
  const entry=${JSON.stringify(entry)}
  window.reads=0
  window.mode="good"
  window.used=91
  const read=async(url,options)=>{
    window.reads+=1
    if(window.mode==="refused")return new Response("{}",{status:503})
    if(window.mode==="offline")throw new TypeError("Failed to fetch")
    if(window.mode==="silent")return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason)))
    const now=Date.now()-60000 // filed by an earlier turn
    const rows=window.mode==="signed-out"?{}:{[entry.legacyConnectionId]:{rateLimitObservedAt:now,rateLimitWindows:[{windowName:"seven_day",windowMinutes:10080,usedPercent:window.used,observedAt:now,resetsAt:now/1000+7200}]}}
    return Response.json({ok:true,providers:{},connections:{codex:rows},codexResetCredits:null,defaultSourceBindings:{},local:{"anthropic-cli":null,codex:null}})
  }
  createRoot(document.getElementById("root")).render(<Active active><AiConnectionsSubscriptionUsage entry={entry} profileKey="fixture" fetchImpl={read}/></Active>)
  window.__ready=true
` })

for (const failure of ["refused", "offline", "silent"] as const) {
  test(`limits already on screen survive an automatic re-read that is ${failure}`, async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await script, { fakeClock: true })
    page.setDefaultTimeout(5000)
    const card = page.getByTestId("ai-connection-subscription-usage")
    const settled = page.locator('[data-testid="ai-connection-subscription-usage"][aria-busy="false"]')
    await card.getByText(/9% left/).first().waitFor()
    await settled.waitFor()

    await page.evaluate(`window.mode=${JSON.stringify(failure)}`)
    await page.clock.runFor(61_000)
    await page.waitForFunction("window.reads===2")
    if (failure === "silent") await page.clock.runFor(21_000)
    await settled.waitFor()
    assert.match(await card.innerText(), /9% left/, "the last reading stays")
    assert.doesNotMatch(await card.innerText(), /Status unavailable/)

    // The next good read replaces it.
    await page.evaluate("window.mode='good';window.used=40")
    await page.clock.runFor(61_000)
    await card.getByText(/60% left/).first().waitFor()

    // An answer that no longer knows this account is not a failed read: the old numbers go.
    await page.evaluate("window.mode='signed-out'")
    await page.clock.runFor(61_000)
    await card.getByText(/Status unavailable/).waitFor()
    assert.doesNotMatch(await card.innerText(), /% left/)
    assert.deepEqual(errors, [])
  })
}
