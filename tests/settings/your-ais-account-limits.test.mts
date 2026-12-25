import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const now = "2026-12-19T10:00:00Z"
function account(n: number, driverId: string, label: string) {
  const connectionId = "cvconn_01234567-89ab-4cde-8123-456789abcde" + n
  const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
  return CodevalancheConfiguredConnectionSchema.parse({
    connectionId, driverId, label, kind: n === 1 ? "native_account" : "managed_account", method: "official_login",
    harnessId: driverId === "codex" ? "codex" : "claude-code", profileId: n === 1 ? null : "acct_0000000" + n,
    legacyConnectionId: String(n).repeat(32), configurationRevision: null, modelReferences: [],
    modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
    stateVector: { connectionId, providerId: driverId, configRevision: null, activationId: null, credentialRef: null,
      runtimeRevision: null, mutationState: "idle", revision: 1, observedAt: now, freshness: "current",
      configuration: axis("saved"), install: axis("installed"), auth: axis("unknown"), catalog: axis("not_loaded"),
      probe: axis("untested"), policy: axis("allowed"), role: axis("not_qualified"),
      credential: { saved: axis("saved"), loaded: axis("unknown") } },
  })
}

test("Your AIs opens the requested account directly and reuses only its own usage reading", async t => {
  const entries = [account(1, "codex", "Home"), account(2, "codex", "Work"), account(3, "anthropic-cli", "Research")]
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {bindCodevalancheDesktopModelsAuthorityProfileScope} from "@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot"
      import {createRoot} from "react-dom/client"
      import {AiConnectionsSection} from "@/app/studio/settings/_components/AiConnectionsSection"
      import {AiConnectionLimitsCard} from "@/app/studio/settings/_components/AiConnectionLimitsCard"
      import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
      const entries=${JSON.stringify(entries)}
      bindCodevalancheDesktopModelsAuthorityProfileScope("fixture")
      const [a,b,c]=entries
      window.calls=[]
      const read=async (url,options)=>{
        window.calls.push(url)
        const time=Date.now()
        const row=(mins,used,age=1,reset=3600)=>({windowMinutes:mins,usedPercent:used,observedAt:time-age*60000,resetsAt:time/1000+reset})
        const mode=window.mode
        if(mode==="denied")return new Response("private failure",{status:403})
        if(mode==="offline")throw Error("private failure")
        if(mode==="late")await new Promise(resolve=>window.release=resolve)
        const weekly=row(10080,91,mode==="old"?20:mode==="future"?-1:1,mode==="expired"?-1:7200)
        if(mode==="missing")delete weekly.observedAt
        if(mode==="no-reset")delete weekly.resetsAt
        if(mode==="no-percent")delete weekly.usedPercent
        const answer={ok:true,providers:{codex:{rateLimitWindows:[row(300,23)]}},
          defaultSourceBindings:{codex:{configuredConnectionId:a.connectionId,legacyConnectionId:a.legacyConnectionId,
            authenticationGeneration:"fixture",storedUsageBound:true}},
          connections:{codex:{[b.legacyConnectionId]:{rateLimitWindows:[row(300,36),weekly]}},
            "anthropic-cli":{[c.legacyConnectionId]:{rateLimitWindows:[row(300,48)]}}}}
        if(mode==="unbound")answer.connections.codex={}
        return Response.json(answer)
      }
      function App(){
        const [active,show]=React.useState(false),[profile,setProfile]=React.useState("fixture")
        window.show=show
        window.profile=setProfile
        return <Active active={active}><AiConnectionsSection initialConnectionId={b.connectionId}
          inventory={{entries,generation:"fixture",sources:{accounts:"current"}}} operations={[]} offers={[]}
          actionsForConnection={()=>[]} describeConnection={entry=>({providerName:entry.label,methodLabel:"Subscription",advanced:[]})}
          limitsContent={entry=><AiConnectionLimitsCard entry={entry} profileKey={profile} fetchImpl={read}/>}/>
        </Active>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const fixture = await browser.newPage()
  const unexpected: string[] = []
  await fixture.route("**/*", route => {
    const url = new URL(route.request().url())
    if (url.origin !== "http://codevalanche-component.test" || url.pathname !== "/api/codevalanche-desktop/settings") {
      unexpected.push(url.href)
      return route.abort()
    }
    return route.fulfill({ json: { ok: true, settings: {} } })
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { page: fixture, fixedTime: now })
  page.setDefaultTimeout(4000)
  const calls = () => page.evaluate("window.calls")
  const usage = page.getByTestId("ai-connection-subscription-usage")
  const summary = page.getByTestId("ai-connection-limiting-window")
  const select = (i: number) => page.locator('button[data-connection-id="' + entries[i].connectionId + '"]').click()
  await page.getByTestId("ai-connection-details").waitFor()
  assert.deepEqual(await calls(), [])
  await page.evaluate("window.show(true)")
  await usage.getByText(/9% left/).first().waitFor()
  console.log("initial", await usage.innerText(), await calls())
  assert.match(await summary.innerText(), /9% left/)
  assert.match(await summary.innerText(), /Resets.*\d+:\d+/)
  assert.equal((await usage.innerText()).match(/9% left/g)?.length, 1)
  assert.match(await usage.innerText(), /64% left/)
  assert.ok((await usage.innerText()).indexOf("9% left") < (await usage.innerText()).indexOf("64% left"))
  assert.doesNotMatch(await usage.innerText(), /77%|52%/)
  await select(0)
  await summary.getByText(/77% left/).waitFor()
  await select(2)
  await summary.getByText(/52% left/).waitFor()
  assert.doesNotMatch(await usage.innerText(), /9%|64%|77%/)
  const path = "/api/codevalanche-desktop/usage"
  assert.deepEqual(await calls(), [path + "?local=codex", path + "?local=codex", path])
  await page.evaluate("window.mode='old'")
  await select(1)
  await usage.getByText(/out of date|last use/i).first().waitFor()
  assert.equal(await summary.count(), 0)
  const cases = [["missing", /age unknown/i], ["future", /age unknown/i], ["expired", /reset since/], ["no-percent", /no reading/i],
    ["unbound", /Status unavailable/], ["denied", /Status unavailable/], ["offline", /Status unavailable/]] as const
  for (const [mode, expected] of cases) {
    await page.evaluate(`window.mode='${mode}'`)
    await usage.getByRole("button").click()
    await usage.getByText(expected).waitFor()
    await page.locator('[data-testid="ai-connection-subscription-usage"][aria-busy="false"]').waitFor()
    assert.equal(await summary.count(), 0)
    console.log(mode, await usage.innerText())
    assert.doesNotMatch(await usage.innerText(), /9% left|private failure|77%/)
  }
  await page.evaluate("window.mode='no-reset'")
  await usage.getByRole("button").click()
  await summary.getByText(/9% left.*Reset time not reported/).waitFor()
  await page.evaluate("window.mode='late'")
  await usage.getByRole("button").click()
  await page.waitForFunction("typeof window.release==='function'")
  await page.evaluate("window.mode='normal'")
  await select(0)
  await summary.getByText(/77% left/).waitFor()
  await page.evaluate("window.release()")
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
  assert.match(await summary.innerText(), /77% left/)
  assert.doesNotMatch(await usage.innerText(), /9%|64%/)
  await page.evaluate("window.profile('other')")
  await usage.waitFor({ state: "detached" })
  assert.equal((await calls() as string[]).length, 4 + cases.length + 3)
  console.log("Usage requests", await calls())
  assert.deepEqual(unexpected, [])
  assert.deepEqual(errors, [])
})
