// The card's clock moves every 30 s. A reading measured after its last move was taken for one from the future:
// "No reading", "age unknown", until the clock moved again. The real card is mounted; only its fetch is replaced,
// answering as codevalanche-ai-connections/src/usage/mod.rs does.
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
  window.used=91
  const read=async()=>{
    window.reads+=1
    const now=Date.now()+(window.ahead??0)
    const rows={[entry.legacyConnectionId]:{rateLimitObservedAt:now,rateLimitWindows:[{windowName:"seven_day",windowMinutes:10080,usedPercent:window.used,observedAt:now,resetsAt:now/1000+7200}]}}
    return Response.json({ok:true,providers:{},connections:{codex:rows},codexResetCredits:null,defaultSourceBindings:{},local:{"anthropic-cli":null,codex:null}})
  }
  createRoot(document.getElementById("root")).render(<Active active><AiConnectionsSubscriptionUsage entry={entry} profileKey="fixture" fetchImpl={read}/></Active>)
  window.__ready=true
` })

test("Refresh shows a reading measured since the card's clock last moved", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script, { fakeClock: true })
  page.setDefaultTimeout(5000)
  const card = page.getByTestId("ai-connection-subscription-usage")
  await card.getByText(/9% left/).first().waitFor()
  await page.clock.runFor(10_000)
  await page.evaluate("window.used=40")
  await card.getByRole("button", { name: "Refresh" }).click()
  await card.getByText(/60% left/).first().waitFor()
  assert.doesNotMatch(await card.innerText(), /no reading|age unknown/i)

  // A reading dated a minute ahead still has no known age.
  await page.evaluate("window.ahead=60000")
  await card.getByRole("button", { name: "Refresh" }).click()
  await card.getByText(/age unknown/i).waitFor()
  assert.deepEqual(errors, [])
})
