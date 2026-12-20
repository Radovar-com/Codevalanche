import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import type { CodevalancheConnectionPublicDto } from "../../lib/ai/codevalancheConnectionsContracts.ts"
import { CodevalancheConnectionsRuntimeAuthority } from "../../lib/desktop/codevalancheConnectionsRuntimeBindings.ts"
import { createCodevalancheDesktopProviderCatalogResource } from "../../lib/desktop/codevalancheDesktopProviderCatalogResource.ts"
import { buildCodevalancheConfiguredApiCatalogObservation } from "./codevalancheDesktopConfiguredCatalogScope.mts"
import { createCodevalancheDesktopConfiguredAuthenticationObserver } from "../../lib/desktop/codevalancheDesktopConfiguredAuthentication.ts"
import { projectCodevalancheDesktopConfiguredConnections } from "./codevalancheDesktopConfiguredConnectionProjection.mts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { mountMotionRegression } from "./codevalancheMotionRegression.mts"

export const PRESENTATION_IDS = { a: "cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b: "cvconn_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", account: "cvconn_cccccccc-cccc-4ccc-8ccc-cccccccccccc" }
const stamp = "2026-10-21T10:00:00.000Z", epoch = "presentation_metadata_epoch"
export const PRIVATE_PRESENTATION_VALUES = ["private-person@example.invalid", "PRIVATE_MAX_PLAN", "vendor_stdout_private", "C:/private/vendor/home", "private-native-secret-value"] as const

/** Real owner projection and scoped receipts; fake inputs stand at native/probe metadata boundaries. */
export async function configuredPresentationFixture(options: {
  authentication?: "verified" | "failed" | "inconclusive" | "checking"
  cold?: boolean; unobserved?: boolean; stale?: boolean; disabled?: boolean; pending?: boolean
} = {}) {
  const runtime = new CodevalancheConnectionsRuntimeAuthority(), resource = createCodevalancheDesktopProviderCatalogResource<readonly { id: string }[]>({ now: () => Date.parse(stamp) })
  const row = (connectionId: string, label: string): CodevalancheConnectionPublicDto => {
    const credentialRef = { credentialId: connectionId === PRESENTATION_IDS.a ? "credential_A" : "credential_B", version: "v1" }
    return { connectionId: connectionId as CodevalancheConnectionPublicDto["connectionId"], providerId: "anthropic", label,
      configRevision: 1, credentialRef, mutationState: "idle", createdAt: stamp, updatedAt: stamp,
      activation: { connectionId: connectionId as CodevalancheConnectionPublicDto["connectionId"], configRevision: 1, credentialRef,
        activationId: connectionId === PRESENTATION_IDS.a ? "activation_A" : "activation_B", storeEpoch: epoch,
        policyId: "codevalanche-api-key", policyRevision: 1, enabledForNewRuns: !options.disabled } }
  }
  const a = row(PRESENTATION_IDS.a, "Untested Claude key"), b = row(PRESENTATION_IDS.b, "Healthy Claude key")
  if (options.pending) a.mutationState = "mutation_pending"
  const incarnationId = runtime.apply({ operation: "challenge" }).incarnationId
  if (!options.cold) assert.equal(runtime.apply({ operation: "snapshot", incarnationId, storeEpoch: epoch, storeRevision: 1, legacyDefaults: {},
    connections: [{ connectionId: b.connectionId, providerId: b.providerId, activation: b.activation,
      credentialValue: PRIVATE_PRESENTATION_VALUES[4], runConfig: {} }] }).ok, true)
  assert.equal(runtime.apply({ operation: "inventory", incarnationId, storeEpoch: epoch, storeRevision: 1, metadataRevision: 1, connections: [a, b] }).ok, true)
  const scope = buildCodevalancheConfiguredApiCatalogObservation(b, epoch)!
  await resource.resolveScoped({ ...scope, ticket: 1, verification: { intent: "verify", facet: "authentication", potentiallyBillable: false, effects: ["network"] },
    produce: async () => ({ status: "complete", value: [{ id: "anthropic:fixture" }], verificationOutcome: "verified" }) })
  const target = { kind: "managed_profile", harnessId: "claude-code", profileId: "acct_cccccccc", configuredConnectionId: PRESENTATION_IDS.account } as const
  const auth = createCodevalancheDesktopConfiguredAuthenticationObserver({ resource, now: () => Date.parse(stamp), readSource: () => ({
    connectionId: PRESENTATION_IDS.account, providerId: "anthropic-cli", sourceKey: "profile:claude-code:acct_cccccccc",
    managedRevision: 0, policyRevision: 0, environmentId: "private-environment-generation", fingerprint: "private-source-fingerprint",
    subject: PRIVATE_PRESENTATION_VALUES[0], credentialPresent: true, detached: false,
  }) })
  let releaseChecking: (() => void) | undefined
  const observing = options.authentication ? auth.observe({ target, env: {}, probe: async () => {
    if (options.authentication === "checking") return new Promise<boolean>(resolve => { releaseChecking = () => resolve(false) })
    if (options.authentication === "inconclusive") throw Error(PRIVATE_PRESENTATION_VALUES[2])
    return options.authentication === "verified"
  } }) : null
  if (options.authentication === "checking") await new Promise<void>(resolve => setImmediate(resolve))
  else await observing
  const evidence = auth.evidence(target, {})
  const native = runtime.publicInventory()
  const inventory = projectCodevalancheDesktopConfiguredConnections({ native: options.stale ? { ...native, state: "stale" } : native,
    runtime: options.unobserved ? undefined : runtime.publicState(), accounts: [{ configuredConnectionId: PRESENTATION_IDS.account, profileId: "acct_cccccccc", alias: "Claude Personal",
      harnessId: "claude-code", driverId: "anthropic-cli", legacyConnectionId: "c".repeat(32), accountRef: PRIVATE_PRESENTATION_VALUES[0],
      plan: PRIVATE_PRESENTATION_VALUES[1], vendorOutput: PRIVATE_PRESENTATION_VALUES[2] } as never], slots: [], models: [],
    accountsState: "current", localState: "current", observedAt: stamp, scopedCatalogs: resource.scopedSnapshot(),
    managedConfiguration: { state: "legacy", entries: [] }, authenticationEvidence: evidence ? [evidence] : [] })
  const entry = (id: string) => inventory.entries.find(value => value.connectionId === id)!
  releaseChecking?.(); await observing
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
