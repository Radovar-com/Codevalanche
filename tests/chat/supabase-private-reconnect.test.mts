import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { supabaseReconnectCopy } from "../../lib/localization/codevalancheSupabaseReconnectCopy.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

async function mount(t: TestContext) {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { ConnectedServiceConversation } from "@/app/studio/_components/ConnectedServiceConversation"
      import { useConnectedServiceConversation } from "@/app/studio/_components/useConnectedServiceConversation"
      const probe = window.probe = { posts: [], opened: 0, settings: 0, available: true, mode: "connected", target: "Sample DB", state: "needs_sign_in" }
      window.addEventListener("codevalanche-studio-open-settings", () => probe.settings++)
      const privateValue = "fixture-private-marker"
      window.open = () => { throw Error("unexpected browser") }
      window.codevalancheDesktop = { openExternal: async url => {
        if (url !== "https://example.invalid/?state=" + privateValue) throw Error("unexpected destination")
        probe.opened++
        return {ok:true}
      }}
      window.fetch = async (path, init) => {
        const url = new URL(path, location.href)
        const result = data => Response.json({ok:true,...data})
        if (url.pathname.endsWith("/connected-services")) {
          const primary = url.searchParams.get("conversationId") === "a"
          const row = {id:probe.id ?? "r",service:"supabase",operation:probe.operation ?? "read",target:"Sample DB",outcome:"reconnect",at:"2026-01-01T10:00:00Z",accessToken:privateValue}
          if (probe.link) row.link = probe.link
          return result({actions:primary ? [row] : [],available:probe.state === "connected" || probe.stale ? ["supabase"] : []})
        }
        if (url.pathname.endsWith("/supabase") && url.search === "?workspaceId=demo" && !init.body) {
          return result({available:probe.available,state:probe.state,projects:probe.state==="connected"?[{id:"fake",name:probe.target}]:[],results:[privateValue],error:probe.reason,
            binding:{project:{name:probe.target,id:"fake"},revision:"rev",allowChanges:probe.changes ?? false}})
        }
        const body = JSON.parse(init.body)
        probe.posts.push(body)
        if (!url.pathname.endsWith("/connectors")) throw Error("unexpected route")
        if (body.action === "connect") return result({pendingId:"fake-id",authorizationUrl:"https://example.invalid/?state="+privateValue})
        if (body.action === "wait") {
          if (probe.mode === "pending") return new Promise(()=>{})
          if (probe.mode === "connected") probe.state="connected"
          return result({state:probe.mode,accountLabel:privateValue,error:probe.mode==="failed"?privateValue:null})
        }
        if (body.action === "cancel") return result({})
        throw Error("unexpected action")
      }
      URL.createObjectURL = blob => { blob.text().then(text=>probe.exported=text); return "blob:test" }
      HTMLAnchorElement.prototype.click = () => {}
      function Conversation({id}) {
        const services = useConnectedServiceConversation("demo",id,false)
        return <section data-agent={id}><ConnectedServiceConversation workspaceId="demo" {...services}/></section>
      }
      createRoot(document.getElementById("root")).render(<><Conversation id="a"/><Conversation id="b"/></>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.on("console", message => {
    if (/fixture-private-marker|fake-id|authorizationUrl/.test(message.text())) errors.push("private data logged")
  })
  page.setDefaultTimeout(8000)
  const open = async () => {
    await page.getByTestId("service-reconnect").click()
    assert.equal(await page.evaluate(() => (window as any).probe.settings), 0, "private review instead of the general plugins page")
    await page.getByRole("dialog").waitFor()
  }
  return { page, errors, open }
}

test("Supabase reconnect stays private, requires consent and refreshes availability without replay", async t => {
  const { page, errors, open } = await mount(t)
  await open()
  const dialog = page.getByRole("dialog")
  await page.getByTestId("supabase-connect").waitFor()
  assert.match(await dialog.innerText(), /Read request/)
  assert.match(await dialog.innerText(), /Sample DB/)
  assert.match(await dialog.innerText(), /Read only/)
  assert.match(await dialog.innerText(), /disconnect/i)
  assert.equal(await dialog.locator("input,textarea,[role=switch]").count(), 0)
  await dialog.getByRole("button", {name:"Deny", exact:true}).click()
  assert.deepEqual(await page.evaluate(() => [(window as any).probe.posts,(window as any).probe.opened]), [[],0])
  await open()
  await page.getByTestId("supabase-connect").click()
  await page.locator('[data-agent=b]').getByText("Available here: Supabase").waitFor()
  await dialog.getByText("Connected",{exact:true}).waitFor()
  assert.deepEqual(await page.evaluate(() => [(window as any).probe.posts,(window as any).probe.opened]), [
    [{action:"connect",connectorId:"supabase"},{action:"wait",pendingId:"fake-id"}],1,
  ])
  await page.keyboard.press("Escape")
  assert.equal(await page.getByTestId("service-reconnect").count(), 0)
  await page.getByTestId("service-history-export").click()
  await page.waitForFunction(() => !!(window as any).probe.exported)
  await page.getByText("Service activity", {exact:true}).click()
  await dialog.waitFor()
  const visible = await page.evaluate(() => [
    Array.from(document.body.children).filter(el => el.tagName !== "SCRIPT").map(el => el.outerHTML).join(""),
    (window as any).probe.exported, JSON.stringify(localStorage), JSON.stringify(sessionStorage),
  ])
  assert.doesNotMatch(visible.join(""), /fixture-private-marker|fake-id|authorizationUrl/)
  assert.deepEqual(JSON.parse(visible[1]).actions, [{service:"supabase",operation:"read",target:"Sample DB",outcome:"reconnect",at:"2026-01-01T10:00:00Z"}])
  assert.doesNotMatch(await page.locator('[data-agent=b]').innerText(), /Sample DB/)
  assert.deepEqual(errors, [])
})

test("the private screen refuses a changed binding, missing custody and a disabled change", async t => {
  const { page, errors, open } = await mount(t)
  const dialog = page.getByRole("dialog")
  for (const patch of [
    {target:"Other DB"}, {target:"Sample DB", available:false}, {available:true, link:"https://supabase.com/dashboard/project/different/editor"},
    {link:"https://supabase.com/dashboard/project/fake/editor",operation:"change"},
  ]) {
    await page.evaluate(patch => {
      Object.assign((window as any).probe, patch)
      window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
    }, patch)
    await open()
    if (patch.operation === "change") await dialog.getByText(/Change request/).waitFor()
    await dialog.getByRole("alert").waitFor()
    assert.equal(await dialog.getByTestId("supabase-connect").count(), 0)
    await page.keyboard.press("Escape")
  }
  assert.deepEqual(await page.evaluate(() => (window as any).probe.posts), [])
  await page.evaluate(() => {
    Object.assign((window as any).probe,{changes:true,mode:"failed",stale:true,reason:"supabase_sign_in_again"})
    window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
  })
  await page.locator('[data-agent=a]').getByText("Available here: Supabase").waitFor()
  await open()
  await dialog.getByText("Confirm each SQL change in chat.").waitFor()
  await page.getByTestId("supabase-connect").click()
  await dialog.getByRole("alert").waitFor()
  assert.doesNotMatch(await dialog.innerText(), /fixture-private-marker|fake-id/)
  assert.deepEqual(await page.evaluate(() => (window as any).probe.posts.map((body:any) => body.action)), ["connect","wait"])
  assert.deepEqual(errors, [])
})

test("cancel or a superseding request retires the pending sign-in and never replies to an agent", async t => {
  const { page, errors, open } = await mount(t)
  await page.evaluate(() => { (window as any).probe.mode = "pending" })
  for (const count of [1,2]) {
    await open()
    await page.getByTestId("supabase-connect").click()
    await page.waitForFunction(count => (window as any).probe.opened === count, count)
    assert.doesNotMatch(await page.locator("body").innerText(), /fixture-private-marker|fake-id|authorizationUrl/)
    if (count === 1) await page.getByRole("button",{name:"Cancel",exact:true}).click()
    else await page.evaluate(() => {
      (window as any).probe.id = "new"
      window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
    })
    await page.getByRole("dialog").waitFor({state:"detached"})
    await page.waitForFunction(count => (window as any).probe.posts.length >= count*3, count)
  }
  assert.deepEqual(await page.evaluate(() => (window as any).probe.posts), [1,2].flatMap(() => [
    {action:"connect",connectorId:"supabase"},{action:"wait",pendingId:"fake-id"},{action:"cancel",pendingId:"fake-id"},
  ]))
  assert.deepEqual(errors, [])
})

test("all 18 locales distinguish the operation and explain the shared sign-in", () => {
  const scopes = new Set<string>()
  for (const tag of CODEVALANCHE_UI_LOCALE_TAGS) {
    const { read, change, scope } = supabaseReconnectCopy(tag)
    assert.ok(read && change && read !== change && scope.trim())
    scopes.add(scope)
  }
  assert.ok(scopes.size >= 18)
})
