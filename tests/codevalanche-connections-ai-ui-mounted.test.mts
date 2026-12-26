import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../lib/localization/bundles/enSettings.ts"
import { buildCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"
import { openMotionRegressionBundle } from "./_helpers/codevalancheMotionRegression.mts"

const englishConnectionsCopy = JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)
let englishLtrBundle: string | undefined

function buildConnectionsBundle(copy: string, hold: boolean, direction: "ltr" | "rtl") {
  return buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": "const COPY=" + copy + ";exports.translateCodevalancheSettings=(key,values)=>{let text=COPY[key]??key;for(const[name,value]of Object.entries(values||{}))text=String(text).split('{'+name+'}').join(String(value));return text;};exports.translateCodevalancheSettingsMessage=m=>exports.translateCodevalancheSettings(m.key,m.values);exports.formatCodevalancheSettingsRelativeTime=()=>\"a moment ago\";",
    },
    entry: [
      "import React from 'react';import {createRoot} from 'react-dom/client';",
      "import {AiConnectionsSection} from '@/app/studio/settings/_components/AiConnectionsSection';",
      "const msg=key=>({key:'settings.aiConnections.'+key});const axis=state=>({state,freshness:'current',reason:'owner_observation'});",
      "const connection=(id,label,kind='api_key')=>({connectionId:id,driverId:kind==='local'?'lmstudio':'openai',label,kind,method:kind==='local'?'local':'api_key',harnessId:null,profileId:null,legacyConnectionId:null,configurationRevision:1,modelReferences:[],modelSelection:{kind:'agent_default',availability:'unqualified',effectiveModelId:null,reason:'native_default_transport_unqualified'},stateVector:{connectionId:id,providerId:'openai',configRevision:1,activationId:'activation',credentialRef:null,runtimeRevision:1,mutationState:'idle',revision:1,observedAt:'2026-10-21T09:00:00.000Z',freshness:'current',configuration:axis('saved'),install:axis('unknown'),auth:axis('unknown'),catalog:axis('not_loaded'),probe:axis('untested'),policy:axis('allowed'),role:axis('not_qualified'),credential:{saved:axis('saved'),loaded:axis('loaded')}}});",
      "const a=connection('11111111-1111-4111-8111-111111111111','Key A'),b=connection('22222222-2222-4222-8222-222222222222','Key B');window.__calls={connect:0,verify:[],wrong:0,secretMatches:false};",
      "let release;const gate=" + hold + "?new Promise(r=>release=r):null;window.__release=()=>release?.();",
      "function App(){const[entries,setEntries]=React.useState([a,b]);window.__setEntries=setEntries;const[limited,setLimited]=React.useState(false);window.__setLimited=setLimited;",
      "const offers=[{id:'openai-api',driverId:'openai',category:'api_key',title:'OpenAI API',description:msg('connectDescription'),method:'api_key',existingConnectionIds:limited?[a.connectionId]:[],supportsAdditional:!limited,connect:async values=>{window.__calls.connect++;window.__calls.secretMatches=values.secret===window.__expectedSecret;if(gate)await gate;const entry=connection('33333333-3333-4333-8333-333333333333',values.label||'New key');setEntries(current=>[...current.filter(x=>x.connectionId!==entry.connectionId),entry]);return{state:'completed',connectionId:entry.connectionId,operationId:'save-1'};}},",
      "{id:'lmstudio-local',driverId:'lmstudio',category:'local',title:'LM Studio',description:msg('endpointDescription'),method:'local',requiresEndpoint:true,endpoint:'http://127.0.0.1:1234/v1',existingConnectionIds:[],supportsAdditional:true,connect:async values=>{window.__localEndpoint=values.endpoint;const entry=connection('44444444-4444-4444-8444-444444444444',values.label||'LM Studio','local');setEntries(current=>[...current,entry]);return{state:'completed',connectionId:entry.connectionId,operationId:'local-1'};}}];",
      "return <main dir='" + direction + "' style={{padding:16,maxWidth:760}}><AiConnectionsSection inventory={{schemaVersion:1,generation:'g1',observedAt:'2026-10-21T09:00:00.000Z',sources:{apiKeys:'current',accounts:'current',local:'current'},entries}} offers={offers} operations={[]} describeConnection={entry=>({providerName:entry.kind==='local'?'LM Studio':'OpenAI',category:entry.kind==='local'?'local':'api_key',accountLabel:'API key',methodLabel:'API key',environmentLabel:'This computer',scopeLabel:'Permitted projects',advanced:[]})} actionsForConnection={entry=>[",
      "{id:'wrong',connectionId:entry.connectionId===a.connectionId?b.connectionId:a.connectionId,label:msg('retry'),applies:'now',input:'none',run:async()=>{window.__calls.wrong++;return{state:'completed',connectionId:b.connectionId,operationId:'wrong'}}},",
      "{id:'verify',connectionId:entry.connectionId,purpose:'verify',label:msg('verify'),applies:'now',description:msg('verifyEffects'),input:'none',run:async()=>{if(window.__throwVerify)throw new Error(window.__expectedSecret);window.__calls.verify.push(entry.connectionId);return{state:'completed',connectionId:entry.connectionId,operationId:'verify-1'}}},",
      "...(entry.stateVector.policy.state==='disabled'?[{id:'enable',connectionId:entry.connectionId,label:msg('enableNewRuns'),applies:'next_run',input:'none',run:async()=>{window.__calls.verify.push(entry.connectionId);return{state:'completed',connectionId:entry.connectionId,operationId:'enable-1'}}}]:[]),",
      "{id:'rename',connectionId:entry.connectionId,label:msg('name'),applies:'next_run',input:'label',initialValue:entry.label,run:async label=>{if(window.__throwRename)throw new Error(window.__expectedSecret);setEntries(current=>current.map(x=>x.connectionId===entry.connectionId?{...x,label}:x));return{state:'completed',connectionId:entry.connectionId,operationId:'rename-1'}}},",
      "{id:'delete',connectionId:entry.connectionId,label:msg('delete'),applies:'now',confirmation:{title:msg('confirm'),body:msg('applies.now')},input:'none',run:async()=>{setEntries(current=>current.filter(x=>x.connectionId!==entry.connectionId));return{state:'completed',connectionId:entry.connectionId,operationId:'delete-1'}}}",
      "]}/></main>;}createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;",
    ].join("\n"),
  })
}

async function mountConnections(t: TestContext, width = 900, hold = false, copy: Record<string, string> = CODEVALANCHE_SETTINGS_MESSAGES_EN) {
  const messages = JSON.stringify(copy)
  const direction = width === 320 ? "rtl" : "ltr"
  // Only the ordinary English LTR fixture repeats. Keep the one-off bundles local to their mounts.
  const bundle = messages === englishConnectionsCopy && !hold && direction === "ltr"
    ? (englishLtrBundle ??= await buildConnectionsBundle(messages, hold, direction))
    : await buildConnectionsBundle(messages, hold, direction)
  const { page, errors } = await openMotionRegressionBundle(t, bundle, { viewport: { width, height: 844 } })
  page.setDefaultTimeout(8000)
  await page.getByTestId("ai-connections-section").waitFor()
  t.after(() => assert.deepEqual(errors, []))
  return page
}

test("configured instances without models remain separate and actions bind only the displayed instance", async t => {
  const page = await mountConnections(t)
  assert.equal(await page.getByRole("button", { name: "Manage Key A", exact: true }).count(), 1)
  assert.equal(await page.getByRole("button", { name: "Manage Key B", exact: true }).count(), 1)
  const split = page.getByTestId("settings-ai-split")
  assert.equal(await split.getByTestId("settings-ai-list").count(), 1)
  assert.equal(await split.getByTestId("settings-ai-page").count(), 1)
  assert.equal(await split.getByTestId("ai-connections-group").count(), 0, "provider headers are not shown")
  assert.doesNotMatch(await page.getByRole("button", { name: "Manage Key A", exact: true }).innerText(), /OpenAI/, "the provider is not repeated under the connection")
  await page.getByRole("button", { name: "Manage Key B", exact: true }).click()
  assert.equal(await page.getByTestId("ai-connection-details").getAttribute("data-connection-id"), "22222222-2222-4222-8222-222222222222")
  assert.equal(await page.getByRole("button", { name: "Manage Key B", exact: true }).getAttribute("aria-current"), "page")
  await page.getByRole("button", { name: "Manage Key A", exact: true }).click()
  assert.equal(await page.getByRole("button", { name: "Try again", exact: true }).count(), 0)
  // Owner, 30 Oct 2026: checks the app makes on its own are not offered on the page; the rest sits under More.
  assert.equal(await page.getByRole("button", { name: "Verify", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "More", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Try again", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Delete", exact: true }).count(), 1)
  assert.equal(await page.locator("button:disabled,details,summary,[aria-disabled=true]").count(), 0)
  // AI-urile tale: the list stays beside the page, so there is no Back; the shown row is marked.
  assert.equal(await page.getByRole("button", { name: "Back", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Manage Key A", exact: true }).getAttribute("aria-current"), "page")
})

test("API key save is separate from verification and its uncontrolled secret never enters HTML", async t => {
  const page = await mountConnections(t)
  await page.evaluate(() => { (window as any).__expectedSecret = "private-test-secret" })
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  // Owner, 30 Oct 2026: one click on an offer opens its connection step; nothing is saved or signed in yet.
  // Since 24 Nov the wizard is a dialog over the chosen connection's page, so its fields are read inside it.
  const wizard = page.getByTestId("ai-connection-wizard")
  await wizard.getByRole("button", { name: "OpenAI API", exact: true }).click()
  assert.equal(await page.evaluate(() => (window as any).__calls.connect), 0)
  assert.equal(await wizard.getByRole("heading", { name: "Connect", exact: true }).evaluate(el => el === document.activeElement), true)
  await wizard.getByLabel("Connection name", { exact: true }).fill("Project key")
  const secret = wizard.getByLabel("API key", { exact: true })
  await secret.fill("private-test-secret")
  assert.equal(await secret.getAttribute("value"), null)
  assert.equal((await page.content()).includes("private-test-secret"), false)
  await wizard.getByRole("button", { name: "Save", exact: true }).click()
  await wizard.getByRole("heading", { name: "Verify", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__calls.secretMatches), true)
  assert.deepEqual(await page.evaluate(() => (window as any).__calls.verify), [])
  assert.equal(await wizard.getByTestId("ai-connection-state").innerText(), "Not connected")
  assert.equal(await wizard.getByText("The configuration is saved. This connection has not been verified.", { exact: true }).count(), 0)
  assert.equal((await page.content()).includes("private-test-secret"), false)
  await wizard.getByRole("button", { name: "Verify", exact: true }).click()
  assert.deepEqual(await page.evaluate(() => (window as any).__calls.verify), ["33333333-3333-4333-8333-333333333333"])
  await wizard.getByRole("button", { name: "Verify later", exact: true }).click()
  assert.equal(await page.getByRole("button", { name: "Manage Project key", exact: true }).evaluate(el => el === document.activeElement), true)
})

test("a pasted key whose prefix names its vendor saves through that vendor's offer and never enters HTML", async t => {
  const page = await mountConnections(t)
  await page.evaluate(() => { (window as any).__expectedSecret = "sk-proj-private-test-secret" })
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  const field = page.getByLabel(CODEVALANCHE_SETTINGS_MESSAGES_EN["settings.providers.pasteAnyKey"], { exact: true })
  await field.fill("  sk-proj-private-test-secret  ")
  assert.equal(await field.getAttribute("value"), null)
  await page.getByTestId("ai-connection-paste-key").getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("heading", { name: "Verify", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__calls.connect), 1)
  assert.equal(await page.evaluate(() => (window as any).__calls.secretMatches), true)
  assert.deepEqual(await page.evaluate(() => (window as any).__calls.verify), [])
  assert.equal((await page.content()).includes("private-test-secret"), false)
})

test("a pasted key nobody recognizes is not saved and leaves the API key offers to choose from", async t => {
  const page = await mountConnections(t)
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  await page.getByLabel(CODEVALANCHE_SETTINGS_MESSAGES_EN["settings.providers.pasteAnyKey"], { exact: true }).fill("private-unknown-key")
  assert.equal(await page.getByTestId("ai-connection-paste-key").getByRole("button", { name: "Save", exact: true }).count(), 0)
  await page.getByText(CODEVALANCHE_SETTINGS_MESSAGES_EN["settings.providers.pasteKeyUnknown"], { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__calls.connect), 0)
  assert.equal(await page.getByLabel(CODEVALANCHE_SETTINGS_MESSAGES_EN["settings.providers.pasteAnyKey"], { exact: true }).inputValue(), "private-unknown-key")
  assert.equal(await page.getByRole("button", { name: "OpenAI API", exact: true }).count(), 1)
  assert.equal(await page.getByRole("button", { name: "LM Studio", exact: true }).count(), 1, "format uncertainty does not remove unrelated catalog choices")
  assert.equal((await page.content()).includes("private-unknown-key"), false)
})

test("leaving a pending save prevents delayed previous attempts advancing a new wizard", async t => {
  const page = await mountConnections(t, 900, true)
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  await page.getByRole("button", { name: "OpenAI API", exact: true }).click()
  await page.getByLabel("API key", { exact: true }).fill("private-test-secret")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  // Since 24 Nov the wizard is a dialog: leaving it is Escape, then Add connection opens a new one.
  await page.keyboard.press("Escape")
  await page.getByTestId("ai-connection-wizard").waitFor({ state: "detached" })
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  await page.getByTestId("ai-connection-wizard").waitFor()
  await page.evaluate(() => (window as any).__release())
  assert.equal(await page.getByRole("heading", { name: "Add connection", exact: true }).count(), 1)
  // Only the choose step's empty paste-any-key field remains; the earlier attempt's key field is gone.
  assert.equal(await page.getByLabel("API key", { exact: true }).count(), 0)
  assert.deepEqual(await page.locator("input[type=password]").evaluateAll(fields => fields.map(field => field.id + "=" + (field as HTMLInputElement).value)), ["ai-connection-paste-key="])
})

test("local endpoint configuration mounts with keyboard flow and fits 320px RTL", async t => {
  const page = await mountConnections(t, 320)
  await page.getByRole("button", { name: "Add connection", exact: true }).focus()
  await page.keyboard.press("Enter")
  await page.getByRole("button", { name: "LM Studio", exact: true }).focus()
  await page.keyboard.press("Space")
  await page.getByLabel("Local server address", { exact: true }).fill("http://127.0.0.1:1235/v1")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("heading", { name: "Verify", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__localEndpoint), "http://127.0.0.1:1235/v1")
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2), true)
  assert.equal(await page.getByRole("heading", { name: "Verify", exact: true }).evaluate(el => el === document.activeElement), true)
  // The wizard's own controls are finger-sized; the dialog's X is the shared 32 px close of every app dialog.
  for (const box of await page.getByTestId("ai-connection-wizard").locator("button").evaluateAll(elements => elements.map(el => ({ height: el.getBoundingClientRect().height, width: el.getBoundingClientRect().width })))) {
    assert.ok(box.height >= 44 && box.width >= 44, JSON.stringify(box))
  }
})

test("a disabled instance stays visible with its policy action separate from connection status", async t => {
  const page = await mountConnections(t)
  await page.evaluate(() => (window as any).__setEntries((entries: any[]) => entries.map(entry => ({
    ...entry, stateVector: { ...entry.stateVector, policy: { ...entry.stateVector.policy, state: "disabled" } },
  }))))
  assert.match(await page.getByRole("button", { name: "Manage Key A", exact: true }).innerText(), /Not connected/u)
})

test("correction 9: a connection repair uses its real same-row action instead of a back-only dead end", async t => {
  const page = await mountConnections(t)
  await page.evaluate(() => (window as any).__setEntries((entries: any[]) => entries.map(entry => ({
    ...entry, stateVector: { ...entry.stateVector, policy: { ...entry.stateVector.policy, state: "disabled" } },
  }))))
  await page.getByRole("button", { name: "Manage Key A", exact: true }).click()
  const status = page.getByTestId("ai-connection-primary-status")
  assert.equal(await status.getByRole("button", { name: "Back to Connections", exact: true }).count(), 0)
  assert.equal(await status.getByRole("button", { name: "Enable for new runs", exact: true }).count(), 1)
  await status.getByRole("button", { name: "Enable for new runs", exact: true }).click()
  assert.deepEqual(await page.evaluate(() => (window as any).__calls.verify), ["11111111-1111-4111-8111-111111111111"])
})

test("an owner that disallows additional accounts never offers another account form", async t => {
  const page = await mountConnections(t)
  await page.evaluate(() => (window as any).__setLimited(true))
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  await page.getByRole("button", { name: "OpenAI API", exact: true }).click()
  assert.equal(await page.getByRole("button", { name: "Add another account or key", exact: true }).count(), 0)
  assert.equal(await page.locator("input[type=password]").count(), 0)
  await page.getByRole("button", { name: "Use existing connection: Key A", exact: true }).click()
  assert.equal(await page.getByTestId("ai-connection-details").getAttribute("data-connection-id"), "11111111-1111-4111-8111-111111111111")
})

test("destructive confirmation cancels without mutation, returns focus and deletion focuses a remaining row", async t => {
  const page = await mountConnections(t)
  await page.getByRole("button", { name: "Manage Key A", exact: true }).click()
  await page.getByRole("button", { name: "Delete", exact: true }).click()
  await page.getByRole("alertdialog").waitFor()
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  assert.equal(await page.getByRole("button", { name: "Delete", exact: true }).evaluate(el => el === document.activeElement), true)
  await page.getByRole("button", { name: "Delete", exact: true }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click()
  await page.getByTestId("ai-connections-section").waitFor()
  assert.equal(await page.getByRole("button", { name: "Manage Key A", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Manage Key B", exact: true }).evaluate(el => el === document.activeElement), true)
})

test("rename retains instance identity and thrown vendor errors become safe localized notices", async t => {
  const page = await mountConnections(t)
  await page.getByRole("button", { name: "Manage Key A", exact: true }).click()
  await page.getByRole("button", { name: "Connection name", exact: true }).click()
  await page.getByLabel("Connection name", { exact: true }).fill("Work key")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("heading", { name: "Work key", exact: true }).waitFor()
  assert.equal(await page.getByTestId("ai-connection-details").getAttribute("data-connection-id"), "11111111-1111-4111-8111-111111111111")
  await page.evaluate(() => { (window as any).__throwRename = true; (window as any).__expectedSecret = "sensitive-vendor-error" })
  await page.getByRole("button", { name: "Connection name", exact: true }).click()
  await page.getByLabel("Connection name", { exact: true }).fill("Other key")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("alert").waitFor()
  assert.equal(await page.getByRole("alert").innerText(), "The action could not be completed. Try again from this connection.")
  assert.equal((await page.content()).includes("sensitive-vendor-error"), false)
})

test("Back after saving opens the saved instance instead of creating a second draft", async t => {
  const page = await mountConnections(t)
  await page.getByRole("button", { name: "Add connection", exact: true }).click()
  await page.getByRole("button", { name: "LM Studio", exact: true }).click()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.locator('[data-step="verify"]').waitFor()
  await page.getByRole("button", { name: "Back", exact: true }).click()
  await page.getByTestId("ai-connection-details").waitFor()
  assert.equal(await page.getByTestId("ai-connection-details").getAttribute("data-connection-id"), "44444444-4444-4444-8444-444444444444")
  assert.equal(await page.locator("input").count(), 0)
})

for (const locale of ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
  test("list, detail and three wizard steps render translated at phone width: " + locale, async t => {
    const module = await import("../lib/localization/bundles/" + locale + "Settings.ts")
    const copy = Object.values(module).find(value => value && typeof value === "object" && "settings.aiConnections.title" in value) as Record<string, string> | undefined
    assert.ok(copy, "locale Settings messages")
    const page = await mountConnections(t, locale === "ar" ? 320 : 390, false, copy)
    if (locale !== "en") await page.evaluate(() => document.documentElement.classList.add("dark"))
    const check = async () => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2), true, locale + " overflow")
      assert.doesNotMatch(await page.locator("#root").innerText(), /settings\.aiConnections\./u)
      const small = await page.locator("#root button,#root input,#root p").evaluateAll(elements => elements.filter(element => Number.parseFloat(getComputedStyle(element).fontSize) < 16).map(element => ({ text: element.textContent, font: getComputedStyle(element).fontSize, className: element.className })))
      assert.deepEqual(small, [], "phone copy and controls use existing 16px token")
    }
    await check()
    await page.locator('button[data-connection-id="11111111-1111-4111-8111-111111111111"]').click()
    await page.getByTestId("ai-connection-details").waitFor()
    await check()
    await page.getByRole("button", { name: copy["settings.aiConnections.add"], exact: true }).click()
    await check()
    await page.getByRole("button", { name: "LM Studio", exact: true }).click()
    await check()
    await page.getByRole("button", { name: copy["settings.aiConnections.save"], exact: true }).click()
    await page.locator('[data-testid="ai-connection-wizard"][data-step="verify"]').waitFor()
    await check()
    assert.equal(await page.locator("button:disabled,details,summary,[aria-disabled=true]").count(), 0)
  })
}


test("inline rename stays aligned, supports Escape and saves with Enter", async t => {
  const page = await mountConnections(t, 900);
  await page.getByRole("button", {name:"Connection name",exact:true}).click();
  const name=page.getByRole("textbox",{name:"Connection name",exact:true});
  const save=page.getByRole("button",{name:"Save",exact:true});
  const cancel=page.getByRole("button",{name:"Cancel",exact:true});
  const fieldBox=await name.boundingBox(), saveBox=await save.boundingBox(), cancelBox=await cancel.boundingBox();
  assert.ok(fieldBox && saveBox && cancelBox);
  const focus = await name.evaluate(el => ({shadow:getComputedStyle(el).boxShadow, border:getComputedStyle(el).borderColor, neutral:getComputedStyle(el).getPropertyValue('--ui-border-strong').trim()}));
  assert.ok(focus.shadow === 'none' || /0px 0px 0px 0px/.test(focus.shadow), 'no colored focus ring');
  assert.ok(Math.abs((fieldBox.y+fieldBox.height/2)-(saveBox.y+saveBox.height/2)) <= 2, "save is vertically centered with the field");
  assert.ok(Math.abs((fieldBox.y+fieldBox.height/2)-(cancelBox.y+cancelBox.height/2)) <= 2, "cancel is vertically centered with the field");
  assert.ok(saveBox.x >= fieldBox.x+fieldBox.width-1 && cancelBox.x >= saveBox.x+saveBox.width-1, "actions follow the field");
  await name.press("Escape");
  await name.waitFor({state:"detached"});
  assert.equal(await name.count(),0);
  await page.getByRole("button", {name:"Connection name",exact:true}).click();
  await page.getByRole("textbox",{name:"Connection name",exact:true}).fill("New name");
  await page.getByRole("textbox",{name:"Connection name",exact:true}).press("Enter");
  await page.getByRole("heading",{name:"New name",exact:true}).waitFor();
});


test("connections heading and compact icon actions keep accessible names", async t => {
 const page=await mountConnections(t);
 const heading=page.getByRole("heading",{name:"Connections",exact:true});
 await heading.waitFor();
 const add=page.getByTestId("settings-ai-add"), split=page.getByTestId("settings-ai-split");
 const hb=await heading.boundingBox(), ab=await add.boundingBox(), sb=await split.boundingBox();
 assert.ok(hb && ab && sb && hb.y+hb.height<=sb.y && ab.y+ab.height<=sb.y && ab.x>hb.x);
 const del=page.getByRole("button",{name:"Delete",exact:true});
 assert.equal((await del.innerText()).trim(), "", "delete is icon-only");
 assert.equal(await del.locator("svg").count(),1);
});
