// Regression: "Ask→Full not applied on the next message". The user switched the
// native permission picker from Ask to Full access between two turns, sent the
// next message, and that turn still ran with Ask: the composer's submit
// callback had been rendered while Ask was selected and admitted the mode it
// had closed over instead of the picker's current intent.
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { withAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

const ask = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } as const
const full = { contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" } } as const
type Mode = typeof ask | typeof full

test("Ask then Full: the next message after an idle picker switch is admitted with Full", async () => {
  let pickerIntent: Mode = ask
  const admitted: unknown[] = []
  const fixture = createAgentChatSubmitFixture({
    entry: {
      nativePermission: ask,
      readNativePermissionForSubmit: () => structuredClone(pickerIntent),
      chat: { ...createAgentChatSubmitFixture().entryPorts.chat, agentPrompt: "next message", composerReferences: [] },
    },
    ports: {
      finalizeNativePermissionForSubmit: async () => structuredClone(pickerIntent),
      runCodevalancheDesktopAgentProtocolDraft: async draft => { admitted.push(structuredClone(draft.nativePermission)) },
    },
  })
  // The form keeps the submit callback of the render in which Ask was selected.
  const send = fixture.entryActions.handleRunAgentLoop

  await send({ preventDefault() {} } as never, null)
  assert.deepEqual(admitted, [ask], "the first turn runs with Ask")

  const notes: unknown[] = []
  withAgentChatLiveNativePermission(permission => { pickerIntent = permission as Mode }, () => null, note => notes.push(note))(full)
  assert.deepEqual(notes, [], "no run is working, so the pick is simply the next message's mode")

  await send({ preventDefault() {} } as never, null)
  assert.equal(admitted.length, 2)
  assert.deepEqual(admitted[1], full, "the next message must run with Full access, not the previous Ask")
})

test("Ask then Full in the mounted permission owner: the next send of an existing conversation binds Full", async t => {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildCodevalancheChromiumBundle({
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {useAgentChatNativePermissionPreference} from '@/app/studio/_components/containers/useAgentChatNativePermissionState';
      const ask={contractId:'codex',value:':read-only',native:{permissions:':read-only'}};
      const full={contractId:'codex',value:':danger-full-access',native:{permissions:':danger-full-access'}};
      const catalog={harnessId:'codex',providerSupported:true,profiles:[ask,full].map(p=>({id:p.value,description:null,allowed:true}))};
      window.fetch=()=>Promise.resolve(new Response('{}',{status:200}));
      let owner,retainedSend;
      function Harness(){
        const [selections,setSelections]=React.useState({modelAuthorityIdentity:'account',permissions:{codex:ask},conversationIds:{codex:'conv-1'}});
        owner=useAgentChatNativePermissionPreference({input:{selectedWorkspace:{id:'ws',rootDir:'C:/fixture'},composerDraftStorageSubject:{tenantId:'t',userId:'u'},conversationId:'conv-1',conversation:null},
          selectedHarnessId:'codex',nativePermissionEntryPoint:'project',modelAuthorityIdentity:'account',readReportedRunId:()=>null,discovery:{nativePermissionsByHarness:selections.permissions,nativePermissionCatalog:catalog,
          setNativePermissionSelections:setSelections,permissionDiscovery:{status:'ready',isPolicyCurrent:()=>true,vocabulary:null}}});
        // The composer's send, as rendered while Ask was selected: it resolves the
        // permission the native turn is admitted with.
        const rendered=owner;
        if(!retainedSend)retainedSend=async()=>{
          const admitted=rendered.finalizeNativePermissionForSubmit
            ? await rendered.finalizeNativePermissionForSubmit('conv-1',false)
            : (rendered.readNativePermissionForSubmit ? rendered.readNativePermissionForSubmit() : rendered.nativePermission);
          return admitted?.value??null;
        };
        window.__askToFull={send:()=>retainedSend(),
          pickFullAndSend:()=>{owner.handleSelectNativePermission(full);return retainedSend()}};
        return <output>{owner.nativePermission?.value}</output>;
      }createRoot(document.getElementById('root')).render(<Harness/>);`,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/desktop/codevalancheDesktopRuntimeInventoryClient": "module.exports={};",
      "lib/ui/codevalancheStudioBackgroundReads": "module.exports={};",
      "app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness": "module.exports={};",
      "app/studio/_components/containers/useAgentChatNativePermissionCatalog": "module.exports={};",
    },
  }) })
  await page.waitForFunction(() => document.querySelector("output")?.textContent === ":read-only")
  assert.equal(await page.evaluate(() => (window as any).__askToFull.send()), ":read-only", "the first turn runs with Ask")
  assert.equal(await page.evaluate(() => (window as any).__askToFull.pickFullAndSend()), ":danger-full-access",
    "a send in the same gesture as the Ask→Full pick binds Full")
  await page.waitForFunction(() => document.querySelector("output")?.textContent === ":danger-full-access")
  assert.equal(await page.evaluate(() => (window as any).__askToFull.send()), ":danger-full-access",
    "after the picker shows Full, the next message is still admitted with Full")
  assert.deepEqual(errors, [])
})
