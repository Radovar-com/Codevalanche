import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * The organizer remembers at most 500 closed cards for all projects and refuses the next one. The
 * sidebar dropped that refusal: Close, Snooze and Label did nothing, card after card. The real card
 * environment, tab menu handler and organizer model run here with real React state.
 */
const script = () => buildCodevalancheChromiumBundle({ stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
}, entry: `import React from"react";import{createRoot}from"react-dom/client";import{flushSync}from"react-dom";
  import{buildCodevalancheStudioSidebarCardEnvironment as build,createCodevalancheStudioSidebarNavigationHandlers as handlers}from"@/app/studio/_components/codevalancheStudioSidebarNavigationHandlers";
  import{readCodevalancheStudioSidebarOrganizerState as read}from"@/app/studio/_components/codevalancheStudioSidebarOrganizerModel";
  const closed=n=>({...read(window.localStorage),closedConversations:{ids:Array.from({length:n},(_,i)=>"w1:old"+i),savedAt:"2026-01-01T00:00:00.000Z"}});
  let start,key=0;const root=createRoot(document.getElementById("root"));
  function App(){const[state,setOrganizerState]=React.useState(start),[error,setError]=React.useState(null),tab=React.useRef(state);tab.current=state;
    window.env=build({attention:new Map(),closedKeys:new Set(state.closedConversations?.ids),organizerHydrated:true,organizerState:state,setOrganizerState,setError});
    window.tab=handlers({organizerHydrated:true,organizerForTabContext:tab,setOrganizerState,organizerDurablePublishable:false,setProjectActionError:setError,workspaces:[],taskWorkspaces:[]});
    window.view={count:state.closedConversations?.ids.length??0,error};return null}
  window.begin=n=>{start=closed(n);flushSync(()=>root.render(<App key={++key}/>))};
  window.act=run=>{flushSync(()=>run(window));return window.view};window.__ready=true;` })

test("a card the sidebar cannot close is reported, and closing works again after one is reopened", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const act = (body: string) => page.evaluate(source => (window as any).act(new Function("w", source)), body) as Promise<{ count: number; error: string | null }>
  const begin = (count: number) => page.evaluate(n => (window as any).begin(n), count)
  const failed = "Could not update conversation."
  await begin(3)
  assert.deepEqual(await act('w.env.setClosed("w1","new",true)'), { count: 4, error: null })
  await begin(500)
  assert.deepEqual(await act('w.env.setClosed("w1","new",true)'), { count: 500, error: failed })
  assert.deepEqual(await act('w.env.setClosed("w1","old0",false)'), { count: 499, error: null })
  assert.deepEqual(await act('w.env.setClosed("w1","new",true)'), { count: 500, error: null })
  assert.deepEqual(await act('w.env.snooze("w1","later")'), { count: 500, error: failed })
  await begin(499)
  assert.deepEqual(await act('for(const id of ["a","b"])w.env.setClosed("w1",id,true)'), { count: 500, error: failed }, "a selection closed at once")
  await begin(500)
  assert.deepEqual(await act('w.tab.toggleTabContextClosed("w1","new")'), { count: 500, error: failed }, "the tab's own menu")
  assert.deepEqual(errors, [])
})
