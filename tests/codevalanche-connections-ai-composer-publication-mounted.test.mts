import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "./_helpers/codevalancheMotionRegression.mts"

test("mounted read-only composer subscription paints shared catalog changes while preserving selection, run, draft and plan", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {createStudioChatModelDiscovery} from '@/app/studio/_components/containers/studioChatModelDiscovery';
    import {useStudioChatPublishedModels} from '@/app/studio/_components/containers/useStudioChatPublishedModels';
    import {createInitialStudioChatState,reduceStudioChat} from '@/app/studio/_state/studioChatSlice';
    import {fetchCodevalancheDesktopModels} from '@/lib/desktop/codevalancheDesktopModelPickerClient';
    import {bindCodevalancheDesktopModelsAuthorityProfileScope} from '@/lib/desktop/codevalancheDesktopModelsAuthoritySnapshot';
    const profile='tenant'+String.fromCharCode(0)+'A';bindCodevalancheDesktopModelsAuthorityProfileScope(profile);
    window.__requests=0;let world='first';window.fetch=async()=>{window.__requests++;return Response.json({source:'live',degraded:false,revalidating:false,fallbackReason:null,catalogGeneration:world,
      defaultModelId:'codex:'+world,models:[{id:'codex:'+world,label:world,provider:'codex'}],connections:[]});};
    window.__publish=async name=>{world=name;await fetchCodevalancheDesktopModels(fetch);};
    function App(){const[state,dispatch]=React.useReducer(reduceStudioChat,{preferences:{account:'account-A',harness:'codex'},chat:{...createInitialStudioChatState({selectedChatModelId:'auto'}),
      isRunningAgent:true,agentPrompt:'unsent draft',pendingPrompt:{body:'accepted pending'},plan:{status:'ready',planId:'retained-plan'},latestRun:{runId:'active-run'}}});
      const latest=React.useRef(state);latest.current=state;window.__state=()=>latest.current;
      const discovery=React.useRef(null);if(!discovery.current)discovery.current=createStudioChatModelDiscovery({dispatch,readDesktopMode:()=>({enabled:true}),
        fetchDesktopModels:options=>fetchCodevalancheDesktopModels(fetch,options),fetchCodevalancheModels:async()=>{throw Error('no web')},fetchDesktopRuntimeModels:async()=>[],mergeModelsWithDesktopRuntimeModels:base=>base});
      useStudioChatPublishedModels({enabled:true,profileKey:profile,authorityKey:'epoch-A',isCurrent:()=>true,adopt:discovery.current.adoptPublishedDesktopModels});
      return <main><output data-testid='catalog'>{state.chat.chatModelOptions.map(model=>model.id).join(',')}</output><output data-testid='selection'>{state.chat.selectedChatModelId}</output></main>;
    }createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  await page.waitForTimeout(20)
  await page.evaluate(() => (window as any).__publish("first"))
  await page.getByTestId("catalog").filter({ hasText: "codex:first" }).waitFor()
  const before = await page.evaluate(() => (window as any).__state())
  await page.evaluate(() => (window as any).__publish("second"))
  await page.getByTestId("catalog").filter({ hasText: "codex:second" }).waitFor()
  const after = await page.evaluate(() => (window as any).__state())
  const catalog = new Set(["chatModelOptions", "chatModelsStatus", "chatModelsFallbackReason", "chatModelConnections", "chatProviderCatalogs", "chatModelsReadOnlyPresentation"])
  for (const key of Object.keys(before.chat)) if (!catalog.has(key)) assert.deepEqual(after.chat[key], before.chat[key], key)
  assert.deepEqual(after.preferences, before.preferences)
  assert.equal(await page.getByTestId("selection").innerText(), "auto")
  assert.equal(await page.evaluate(() => (window as any).__requests), 2, "adoption starts no HTTP or catalog timer")
})
