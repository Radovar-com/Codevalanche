import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { TestContext } from "node:test"
import { CodevalancheConfiguredConnectionInventorySchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { mountMotionRegression } from "./codevalancheMotionRegression.mts"

export const PRESENTATION_IDS = { a: "cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b: "cvconn_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", account: "cvconn_cccccccc-cccc-4ccc-8ccc-cccccccccccc" }
/** What the recorded owners held and the inventory must never carry. */
export const PRIVATE_PRESENTATION_VALUES = ["private-person@example.invalid", "PRIVATE_MAX_PLAN", "vendor_stdout_private", "C:/private/vendor/home", "private-native-secret-value"] as const

/** Frozen answers: the inventory of two Claude keys (the first never tested) and one account, one per state. */
const INVENTORIES: Record<string, unknown> = JSON.parse(readFileSync(new URL("../fixtures/configured-presentation-inventories.json", import.meta.url), "utf8"))

export async function configuredPresentationFixture(options: {
  authentication?: "verified" | "inconclusive" | "checking"
  cold?: boolean; unobserved?: boolean; pending?: boolean
} = {}) {
  const state = options.authentication ?? (options.cold ? "cold" : options.unobserved ? "unobserved" : options.pending ? "pending" : "default")
  assert.ok(INVENTORIES[state], `no frozen inventory for ${state}`)
  const inventory = CodevalancheConfiguredConnectionInventorySchema.parse(INVENTORIES[state])
  const entry = (id: string) => inventory.entries.find(value => value.connectionId === id)!
  return { inventory, a: entry(PRESENTATION_IDS.a), b: entry(PRESENTATION_IDS.b), account: entry(PRESENTATION_IDS.account) }
}

export async function mountConfiguredPresentation(t: TestContext, options: Parameters<typeof configuredPresentationFixture>[0] & { missingRuntime?: boolean } = {}) {
  const fixture = await configuredPresentationFixture(options)
  const { page, errors } = await mountMotionRegression(t, { stubsByModule: {
    "lib/localization/codevalancheSettingsLocalization": "const COPY=" + JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN) + ";exports.translateCodevalancheSettings=(key,values)=>{let text=COPY[key]??key;for(const[name,value]of Object.entries(values||{}))text=String(text).split('{'+name+'}').join(String(value));return text;};exports.createCodevalancheSettingsMessage=(key,values)=>values?{key,values}:{key};exports.translateCodevalancheSettingsMessage=m=>exports.translateCodevalancheSettings(m.key,m.values);exports.formatCodevalancheSettingsRelativeTime=()=>\"a moment ago\";",
  }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AiConnectionsSection} from '@/app/studio/settings/_components/AiConnectionsSection';
    import {buildAiConnectionsConfiguredActions} from '@/app/studio/settings/_components/aiConnectionsConfiguredActions';
    import {AiConnectionsRuntimeSetup} from '@/app/studio/settings/_components/AiConnectionsRuntimeSetup';
    import {buildCodevalancheDesktopCliUnavailableUpdateRoute} from '@/lib/desktop/codevalancheDesktopCliQualification';
    const inventory=${JSON.stringify(fixture.inventory)};window.__calls=[];
    const action=async(entry)=>{window.__calls.push(entry.connectionId);if(window.__throw)throw Error(window.__throw);return{state:'completed',connectionId:entry.connectionId,operationId:'exact-action'};};
    const deps={api:{available:true,deleteAvailable:false,patch:action,verify:action,remove:action},managed:{patch:action,remove:action,startManagedLogin:action,startNativeSetup:action},canReconnect:()=>false};
    const progress={schema:'codevalanche.desktop.cli-update-progress@2',cliId:'claude',operationId:'previous-install',sequence:1,phase:'complete',routeKind:'claude_native_self_update',beforeVersion:null,afterVersion:'1.2.3',pendingRestart:false,error:null,updatedAt:1};
    const missing={cliId:'claude',label:'Claude Code',state:'missing',compatibility:{kind:'not_asserted'},readiness:{kind:'none',detail:'fixture'},remediation:{kind:'install',command:null,message:'fixture'},updateRoute:buildCodevalancheDesktopCliUnavailableUpdateRoute({cliId:'claude',selectedExecutable:{path:null,version:null},reason:'not_installed',detail:'fixture'})};
    window.__installCalls=[];window.codevalancheDesktop={cliUpdates:{getState:async id=>id==='claude'?progress:null,onProgress:()=>()=>{},install:async id=>{window.__installCalls.push(id);return{ok:true,outcome:'installed',afterVersion:'1.2.3'};}}};
    createRoot(document.getElementById('root')).render(<main style={{padding:16,maxWidth:760}}><AiConnectionsSection inventory={inventory} offers={[]} operations={[]}
      describeConnection={entry=>({providerName:'Anthropic',category:entry.kind==='api_key'?'api_key':'agents',accountLabel:entry.label,methodLabel:entry.method==='api_key'?'API key':'Official sign-in',environmentLabel:'This computer',scopeLabel:'Permitted projects',advanced:[]})}
      actionsForConnection={entry=>buildAiConnectionsConfiguredActions(entry,deps)}
      repairContent={entry=>${Boolean(options.missingRuntime)}&&entry.kind==='managed_account'?<AiConnectionsRuntimeSetup clis={[missing]} onChanged={async()=>{}}/>:null}
      listFooter={${Boolean(options.missingRuntime)}?<AiConnectionsRuntimeSetup clis={[missing]} onChanged={async()=>{}}/>:null}/></main>);window.__ready=true;
  ` })
  page.setDefaultTimeout(8000)
  t.after(() => assert.deepEqual(errors, []))
  return { ...fixture, page }
}
