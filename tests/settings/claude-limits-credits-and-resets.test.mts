import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const now = "2026-12-23T05:30:00Z"
const connectionId = "cvconn_01234567-89ab-4cde-8123-456789abcde1"
const legacyConnectionId = "1".repeat(32)
const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
const entry = CodevalancheConfiguredConnectionSchema.parse({
  connectionId, driverId: "anthropic-cli", label: "Claude", kind: "native_account", method: "official_login",
  harnessId: "claude-code", profileId: null, legacyConnectionId, configurationRevision: null, modelReferences: [],
  modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
  stateVector: { connectionId, providerId: "anthropic-cli", configRevision: null, activationId: null, credentialRef: null,
    runtimeRevision: null, mutationState: "idle", revision: 1, observedAt: now, freshness: "current",
    configuration: axis("saved"), install: axis("installed"), auth: axis("unknown"), catalog: axis("not_loaded"),
    probe: axis("untested"), policy: axis("allowed"), role: axis("not_qualified"),
    credential: { saved: axis("saved"), loaded: axis("unknown") } },
})

// The state of the owner's screenshot of Anthropic's usage page, 23 Dec 2026.
test("Claude's card warns about the pace, shows the credits, and leaves the reset to Claude's page", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {bindCodevalancheDesktopModelsAuthorityProfileScope} from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
    import {AiConnectionLimitsCard} from "@/app/studio/settings/_components/AiConnectionLimitsCard"
    import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
    const entry=${JSON.stringify(entry)}
    bindCodevalancheDesktopModelsAuthorityProfileScope("fixture")
    window.used=99
    window.opened=[]
    window.requests=[]
    window.codevalancheDesktop={openExternal:async url=>{window.opened.push(url);return{ok:true}}}
    const read=async url=>{
      window.requests.push(url)
      const at=Date.now(),reset=Date.parse("2026-12-24T19:00:00Z")/1000
      const row=(windowName,usedPercent)=>({windowName,windowMinutes:10080,usedPercent,observedAt:at,resetsAt:reset})
      return Response.json({ok:true,providers:{"anthropic-cli":{planTier:"max",rateLimitObservedAt:at,
        rateLimitWindows:[row("seven_day",window.used),row("seven_day_fable",39)],
        extraUsage:{enabled:true,utilization:0,outOfCredits:true,limitCredits:120,spentCredits:0,balanceCredits:null,observedAt:at}}},
        defaultSourceBindings:{"anthropic-cli":{configuredConnectionId:entry.connectionId,legacyConnectionId:entry.legacyConnectionId,
          authenticationGeneration:"fixture",storedUsageBound:true}}})
    }
    createRoot(document.getElementById("root")).render(<Active active><AiConnectionLimitsCard entry={entry} profileKey="fixture" fetchImpl={read}/></Active>)
    window.__ready=true
  ` })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const fixture = await browser.newPage()
  await fixture.route("**/api/codevalanche-desktop/settings", route => route.fulfill({ json: { ok: true, settings: {} } }))
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { page: fixture, fixedTime: now })
  page.setDefaultTimeout(4000)
  const card = page.getByTestId("ai-connection-subscription-usage")
  const warning = page.getByTestId("ai-connection-pace-warning")
  await warning.waitFor()
  assert.match(await warning.innerText(), /Weekly.*at this pace it runs out in 1h 19m, before it resets/i)
  const text = await card.innerText()
  assert.match(text, /1% left/)
  assert.match(text, /Fable/)
  assert.match(await page.getByTestId("ai-connection-extraUsage").innerText(), /Usage credits\s*On · 0% used/)
  assert.match(await page.getByTestId("ai-connection-creditLimit").innerText(), /Monthly limit in credits\s*120/)
  assert.match(await page.getByTestId("ai-connection-creditsSpent").innerText(), /Credits used this month\s*0/)
  assert.match(await page.getByTestId("ai-connection-credits").innerText(), /Credits left\s*None available/)

  const reads = await page.evaluate("window.requests.length")
  const dialog = page.getByTestId("ai-connection-claude-reset-confirmation")
  await page.getByRole("button", { name: "Reset limits" }).click()
  assert.match(await dialog.innerText(), /go back to full.*Your week still resets .*24.*how many you have/is)
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await dialog.waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate("window.opened"), [])
  await page.getByRole("button", { name: "Reset limits" }).click()
  await dialog.getByRole("button", { name: "Continue to Claude" }).click()
  await dialog.waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate("window.opened"), ["https://claude.ai/settings/usage"])
  assert.equal(await page.evaluate("window.requests.length"), reads, "the app itself asked for no reset")

  await page.evaluate("window.used=0")
  await card.getByRole("button", { name: "Refresh" }).click()
  await card.getByText(/100% left/).first().waitFor()
  assert.equal(await warning.count(), 0)
  assert.deepEqual(errors, [])
})
