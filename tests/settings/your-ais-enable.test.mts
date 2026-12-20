import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

function connection(n: number, label: string, policy = "disabled") {
  const connectionId = "cvconn_01234567-89ab-4cde-8123-456789abcde" + n
  const subscription = label === "Signed out"
  const driverId = subscription ? "anthropic-cli" : "openai"
  const revision = subscription ? null : 1
  const saved = !subscription && label !== "Missing"
  const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
  return CodevalancheConfiguredConnectionSchema.parse({
    connectionId, driverId, label, kind: subscription ? "native_account" : "api_key",
    method: subscription ? "official_login" : "api_key", harnessId: subscription ? "claude-code" : null,
    profileId: null, legacyConnectionId: null, configurationRevision: revision, modelReferences: [],
    ...(subscription ? { managedConfiguration: { revision: 1, enabledForNewRuns: false } } : {}),
    modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
    stateVector: { connectionId, providerId: driverId, configRevision: revision, activationId: null,
      credentialRef: saved ? { credentialId: "fixture-" + n, version: "v1" } : null,
      runtimeRevision: null, mutationState: "idle", revision: 1, observedAt: "2026-12-19T10:00:00Z", freshness: "current",
      configuration: axis("saved"), install: axis("installed"), auth: axis(subscription ? "missing" : "not_required"),
      catalog: axis("not_loaded"), probe: axis(label === "Refused" ? "failed" : "untested"), policy: axis(policy),
      role: axis("not_qualified"), credential: { saved: axis(saved ? "saved" : "missing"), loaded: axis("not_loaded") } },
  })
}

test("Enable only changes the selected key's run policy after acceptance, even when the key still needs repair", async t => {
  const entries = [connection(1, "Missing"), connection(2, "Saved"), connection(3, "Refused"),
    connection(4, "Restricted", "disabled_for_project"), connection(5, "Signed out")]
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {AiConnectionsSection} from "@/app/studio/settings/_components/AiConnectionsSection"
      import {buildAiConnectionsConfiguredActions} from "@/app/studio/settings/_components/aiConnectionsConfiguredActions"
      window.writes=[]
      function App(){
        const [entries, setEntries] = React.useState(${JSON.stringify(entries)})
        const api = {available:true, patch:async (entry,patch,secret)=>{
          const {connectionId,configurationRevision}=entry
          window.writes.push({connectionId,configurationRevision,patch,secret})
          if(!window.accept) return {state:"failed",connectionId}
          setEntries(list=>list.map(row=>row.connectionId!==connectionId ? row : {
            ...row, configurationRevision:configurationRevision+1, stateVector:{...row.stateVector,
              configRevision:configurationRevision+1,policy:{...row.stateVector.policy,state:"allowed"}}
          }))
          return {state:"completed", connectionId}
        }}
        return <AiConnectionsSection inventory={{entries,generation:"fixture",sources:{apiKeys:"current",accounts:"current"}}}
          offers={[]} operations={[]} actionsForConnection={row=>buildAiConnectionsConfiguredActions(row,{api,managed:{}})}
          describeConnection={row=>({providerName:row.label,methodLabel:row.method,advanced:[]})}/>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const fixture = await browser.newPage()
  await fixture.route("**/*", route => route.request().url() === "http://codevalanche-component.test/api/codevalanche-desktop/settings"
    ? route.fulfill({ json: { ok: true, settings: {} } }) : route.abort())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { page: fixture })
  page.setDefaultTimeout(4000)
  const details = page.getByTestId("ai-connection-details")
  const select = async (index: number) => {
    const id = entries[index].connectionId
    await page.locator('button[data-connection-id="' + id + '"]').click()
    assert.equal(await details.getAttribute("data-connection-id"), id)
  }
  const enable = details.getByRole("button", { name: "Enable for new runs", exact: true })
  const action = (index: number) => ({ connectionId: entries[index].connectionId,
    configurationRevision: 1, patch: { enabledForNewRuns: true }, secret: { operation: "preserve" } })
  const writes = () => page.evaluate("window.writes")
  await select(0)
  const add = details.getByRole("button", { name: "Add key", exact: true })
  await add.waitFor()
  assert.equal(await enable.count(), 1)
  const owner = await enable.evaluate(el => el.closest("[data-testid]")?.getAttribute("data-testid"))
  console.log("Enable location", owner)
  await enable.click()
  await details.getByText(/The action could not be completed/).waitFor()
  assert.deepEqual(await writes(), [action(0)])
  await page.evaluate("window.accept=true")
  await enable.click()
  await enable.waitFor({ state: "detached" })
  assert.deepEqual(await writes(), [action(0), action(0)])
  assert.equal(await add.count(), 1)
  assert.equal(await details.getByText(/The action could not be completed/).count(), 0)
  await select(1)
  await enable.click()
  await enable.waitFor({ state: "detached" })
  await select(2)
  await details.getByRole("button", { name: "Replace key", exact: true }).waitFor()
  assert.equal(await enable.count(), 1)
  await select(3)
  assert.equal(await enable.count(), 0)
  await select(4)
  await details.getByRole("button", { name: "Sign in", exact: true }).waitFor()
  assert.equal(await enable.count(), 0)
  await select(0)
  assert.equal(await enable.count(), 0)
  assert.equal(await add.count(), 1)
  assert.deepEqual(await writes(), [action(0), action(0), action(1)])
  assert.deepEqual(errors, [])
  assert.equal(owner, "ai-connection-header-actions")
})
