import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"

test("Settings restores pending metadata before checking and observes each managed tuple once", async t => {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "app/studio/settings/_components/SettingsProviderCatalogState": "exports.useCodevalancheSettingsProviderCatalogSnapshot=()=>window.__snapshot;",
    "app/studio/settings/_components/AiConnectionsSection": "const R=require('react');exports.AiConnectionsSection=()=>R.createElement('div',{'data-testid':'mounted-settings'},'Settings');",
    "app/studio/settings/_components/aiConnectionsClientOwner": "const empty=Object.freeze([]),owner={subscribe:()=>()=>{},read:()=>empty,isAvailable:()=>true};exports.getAiConnectionsClientOwner=()=>owner;exports.activateAiConnectionsClientProfile=()=>{};exports.refreshAiConnectionsClientInventory=async()=>true;exports.refreshAiConnectionsClientModels=()=>{};",
    "app/studio/settings/_components/aiConnectionsPendingIntentJournal": "exports.createAiConnectionsPendingIntentJournal=()=>({});",
    "app/studio/settings/_components/aiConnectionsManagedBrowserActions": "exports.createAiConnectionsManagedBrowserActions=()=>({restorePendingIntents:()=>{window.__restoring=true;return new Promise(resolve=>window.__restore=resolve)}});",
    "app/studio/settings/_components/aiConnectionApiActions": "exports.createAiConnectionApiActions=()=>({available:true,verify:async entry=>{window.__checks.push(['api',entry.connectionId]);return{state:'completed',connectionId:entry.connectionId}}});",
    "app/studio/settings/_components/aiConnectionsAuthenticationAction": "exports.createAiConnectionsAuthenticationAction=()=>async entry=>{window.__checks.push(['auth',entry.managedConfiguration.revision]);return{state:'completed',connectionId:entry.connectionId}};",
    "app/studio/settings/_components/aiConnectionsOffers": "exports.buildAiConnectionsOffers=()=>[];exports.canReconnectAiConnection=()=>true;",
    "lib/desktop/codevalancheDesktopModelsAuthoritySnapshot": "exports.readCodevalancheDesktopModelsAuthorityProfileScope=()=>window.__scope;",
    "lib/desktop/codevalancheDesktopSecretsClient": "exports.CODEVALANCHE_DESKTOP_SECRET_PROVIDERS=[];exports.isCodevalancheDesktopConnectionsAvailableFromGlobal=()=>true;exports.isCodevalancheDesktopConnectionDeleteAvailableFromGlobal=()=>true;exports.listCodevalancheDesktopConnectionsFromGlobal=async()=>({ok:true,connections:[]});",
    "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings=k=>k;exports.translateCodevalancheSettingsMessage=m=>m.key;exports.createCodevalancheSettingsMessage=key=>({key});",
  }, entry: `import React from'react';import{createRoot}from'react-dom/client';import{AiConnectionsSettings}from'@/app/studio/settings/_components/AiConnectionsSettings';
    window.__scope='fixture'+String.fromCharCode(0)+'user';window.__checks=[];window.fetch=()=>new Promise(()=>{});
    const axis=state=>({state,freshness:'current'}),api={connectionId:'cvconn_11111111-1111-4111-8111-111111111111',kind:'api_key',driverId:'openai',configurationRevision:1,stateVector:{freshness:'current',mutationState:'idle',activationId:'fixture-act',credentialRef:{credentialId:'fixture-credential',version:'v1'},configuration:axis('saved'),credential:{saved:axis('saved'),loaded:axis('loaded')},policy:axis('allowed'),probe:axis('checking')}};
    const account={connectionId:'cvconn_22222222-2222-4222-8222-222222222222',kind:'managed_account',driverId:'codex',harnessId:'codex',configurationRevision:null,managedConfiguration:{revision:1},stateVector:{mutationState:'idle',activationId:null,credentialRef:null,auth:axis('pending'),policy:axis('allowed')}};
    const publish=revision=>window.__snapshot={presentation:{configuredConnectionInventory:{generation:String(revision),entries:[api,{...account,managedConfiguration:{revision}}]}}};publish(1);
    function App(){
      const [version,rerender]=React.useState(0);
      window.__publish=revision=>{publish(revision);rerender(value=>value+1)};
      React.useEffect(()=>{window.__committedPublication=version},[version]);
      return <AiConnectionsSettings connectionsProfileKey={window.__scope} model={null} settings={null} isLoading={false} isSaving={false} error={null} notice={null} onProviderSave={async()=>{}} onProviderOrderChange={async()=>{}} onProviderConnect={()=>{}} onOpenAbout={()=>{}}/>;
    }
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForFunction(() => (window as any).__restoring === true)
  assert.deepEqual(await page.evaluate(() => (window as any).__checks), [], "an old pending owner must be settled before a once-only check is consumed")
  await page.evaluate(() => (window as any).__restore())
  await page.waitForFunction(() => (window as any).__checks.length === 2)
  assert.deepEqual(await page.evaluate(() => (window as any).__checks), [["api", "cvconn_11111111-1111-4111-8111-111111111111"], ["auth", 1]])
  await page.evaluate(() => (window as any).__publish(1))
  // The parent effect follows the mounted Settings reconciliation effects.
  await page.waitForFunction(() => (window as any).__committedPublication === 1)
  assert.equal(await page.evaluate(() => (window as any).__checks.length), 2, "the same full tuple is checked once despite a new feed publication")
  await page.evaluate(() => (window as any).__publish(2))
  await page.waitForFunction(() => (window as any).__checks.length === 3)
  assert.deepEqual(await page.evaluate(() => (window as any).__checks[2]), ["auth", 2], "a changed managed revision gets one new observation")
})
