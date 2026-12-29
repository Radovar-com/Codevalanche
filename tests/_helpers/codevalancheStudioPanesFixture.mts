import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "./codevalancheChromiumComponentBundle.mts"

/**
 * THE STUDIO'S PANES, MOUNTED AS THE SHELL WIRES THEM (owner, 14 Oct 2026: the
 * side panel became panes beside the conversation; afternoon: each
 * conversation has its own).
 *
 * The real panes hook, content area, pane bar, host and pane content, with the
 * Browser's per-conversation tabs from their real hook; only the panes'
 * bodies (editor, changes, Browser, shell) are stand-ins a test may replace.
 * `window.__panes` is the controller; `window.__select(conversationId, ids,
 * workspaceId)` moves to another conversation or project; `window.__browserTabsOf`
 * is a conversation's Browser tabs as its run gets them. Every close the
 * panes ask about is recorded in `window.__confirmCloseCalls`, and the Files
 * editor's buffer is kept beside the panes, as the shell's file editor
 * controller keeps it (`fileEditorController.buffer`/`setBuffer`).
 */

/** `next/dynamic` as the app loads it: lazily, then on screen. */
export const CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB = `const React=require("react");exports.__esModule=true;exports.default=(loader,options)=>{const C=React.lazy(()=>loader().then(component=>({default:component.default??component})));return props=>React.createElement(React.Suspense,{fallback:options?.loading?.()??null},React.createElement(C,props))};`

export function codevalancheStudioPaneLeafStub(name: string, text: string): string {
  return `exports.${name}=()=>require("react").createElement("p",null,${JSON.stringify(text)});`
}

/** What `mountMotionRegression` needs besides the entry; `bodies` replaces pane bodies by module. */
export function codevalancheStudioPanesFixtureStubs(bodies: Readonly<Record<string, string>> = {}) {
  return {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/ui/codevalancheKeymapRuntime": 'exports.useCodevalancheKeymap=()=>require("@/lib/ui/keyboard-keymap.ts").EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP;',
      "app/studio/_components/containers/FileEditorContainer": codevalancheStudioPaneLeafStub("FileEditorContainer", "Open file") + "exports.useFileEditorController=()=>null;",
      // 1.1.36, bug 13: the Changes panel draws the pane's header with the pane's controls.
      "app/studio/_components/CodevalancheStudioGitChangesPanel": `const React=require("react");exports.CodevalancheStudioGitChangesPanel=input=>React.createElement(React.Fragment,null,React.createElement("div",{className:"cv-studio-panel-header flex"},React.createElement("h2",null,"Changes"),input.headerControls),React.createElement("p",null,"Local changes"));`,
      // Owner, 12 Oct 2026: which conversation's tabs the Browser shows is read off its props.
      "app/studio/_components/CodevalancheStudioBrowserPanel": 'const React=require("react");exports.CodevalancheStudioBrowserPanel=props=>React.createElement("div",null,React.createElement("p",null,"Browser page"),React.createElement("p",{"data-browser-tabs":"shown"},String(props.tabsScopeKey??"the project")+" taking "+String(props.conversationId??"any")),props.headerControls);',
      // The Android pane drives a real emulator; its body is a stand-in like the shell's.
      "app/studio/_components/CodevalancheStudioAndroidDevicePanel": 'const React=require("react");exports.CodevalancheStudioAndroidDevicePanel=props=>React.createElement("div",null,React.createElement("p",null,"Android device"),props.controls);',
      "app/studio/_components/CodevalancheStudioPtyTerminalSurface": 'const React=require("react");exports.CodevalancheStudioPtyTerminalSurface=props=>React.createElement("div",null,React.createElement("p",null,"Interactive shell"),props.headerControls);',
      ...bodies,
    },
  }
}

export function buildCodevalancheStudioPanesFixtureEntry(input: {
  /** JSX above the content area: the test's own controls (`panes` is in scope). */
  controls?: string
  /** JSX inside the conversation's container. */
  conversation?: string
} = {}): string {
  const controls = input.controls
    ?? '<button onClick={()=>panes.toggleAll()}>Toggle side panel</button><button onClick={()=>panes.open("browser")}>Open browser</button>'
  const conversation = input.conversation ?? "Conversation {selected.selectedConversationId}"
  return `import React,{useState,useEffect,useRef} from "react";import {createRoot} from "react-dom/client";
      import {useCodevalancheStudioPanes} from "@/app/studio/_components/useCodevalancheStudioPanes";
      import {useCodevalancheStudioConversationBrowserScope} from "@/app/studio/_components/useCodevalancheStudioConversationBrowserScope";
      import {acceptCodevalancheBrowserDraftMaterialization} from "@/app/studio/_components/codevalancheStudioBrowserDraftMaterialization";
      import {CodevalancheStudioPaneWorkspace} from "@/app/studio/_components/CodevalancheStudioPaneWorkspace";
      import {CodevalancheStudioPaneHost} from "@/app/studio/_components/CodevalancheStudioPaneHost";
      import {CodevalancheStudioPaneBar} from "@/app/studio/_components/CodevalancheStudioPaneBar";
      import {CodevalancheStudioPaneContent} from "@/app/studio/_components/CodevalancheStudioPaneContent";
      window.__confirmCloseCalls=[];
      // The bar's text direction reads the desktop settings, as in the app.
      const fixtureSettings=${JSON.stringify(createDefaultCodevalancheDesktopSettings())};
      const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>new URL(typeof input==="string"?input:input.url,location.href).pathname==="/api/codevalanche-desktop/settings"
        ?Promise.resolve(Response.json({ok:true,settings:fixtureSettings,providerReadiness:[],source:"file",writable:true,error:null})):nativeFetch(input,init);
      function Shell({selected}){
        const composerHostRef=useRef(null)
        const {browserTabsScope,browserTabsOf}=useCodevalancheStudioConversationBrowserScope({workspaceId:selected.workspace.id,conversationId:selected.selectedConversationId,conversations:selected.conversationSummaries})
        const [buffer,setBuffer]=useState("")
        const fileEditorController={state:{openCodeFileTabs:[]},activeCodeSelectedPath:null,isDirty:buffer!=="",buffer,setBuffer}
        const panes=useCodevalancheStudioPanes({workspaceId:selected.workspace.id,conversationId:selected.selectedConversationId,conversations:selected.conversationSummaries,
          composerHostRef,confirmClose:async kinds=>{window.__confirmCloseCalls.push([...kinds]);return true}})
        window.__panes=panes
        window.__browserTabsOf=browserTabsOf
        const [sideChatTabs,setSideChatTabs]=useState(["side-1"])
        const [sideChatActive,setSideChatActive]=useState("side-1")
        const sideChat={tabs:sideChatTabs,conversationId:sideChatActive,selectTab:setSideChatActive,
          closeTab:id=>{const next=sideChatTabs.filter(tab=>tab!==id);setSideChatTabs(next);setSideChatActive(next[0]??null);return next.length>0},
          addTab:()=>{const id="side-"+(sideChatTabs.length+1);setSideChatTabs([...sideChatTabs,id]);setSideChatActive(id)}}
        // The shell lays the content area out as a grid cell, which stretches it to the window's height.
        return <div style={{display:"grid",gridTemplateRows:"auto minmax(0,1fr)",height:"100vh",width:"1600px"}}>
          <div>${controls}</div>
          <CodevalancheStudioPaneWorkspace panes={panes} sidebarCollapsed={false}
            bar={<CodevalancheStudioPaneBar openKinds={panes.openKinds} badges={{changedFileCount:null,terminalBusy:false,sideChatUnread:false}} onToggle={panes.toggle}/>}>
            <div ref={composerHostRef}>${conversation}</div>
            <CodevalancheStudioPaneHost panes={panes} renderPane={(kind,chrome)=><CodevalancheStudioPaneContent kind={kind} name={chrome.name} controls={chrome.controls} hidden={chrome.hidden}
              renderProps={{ currentModelSelection: { isCurrent: false } }} selectedWorkspaceId={selected.workspace.id} workspaceName="Fixture" workspaceRoot="C:/fixture" tree={[]} selectedPath={null} filesLoading={false}
              fileEditorController={fileEditorController} previewUrl={null} previewState={{}} inspectorState={{}} previewDispatch={()=>{}} previewInspectorEnabled={false} onRefreshPreview={()=>{}}
              browserTabsScope={browserTabsScope} browserConversationId={selected.selectedConversationId}
              sideChat={sideChat} sideChatUnread={new Set()} renderSideChat={()=><p>Side chat body</p>} onLastSideChatClosed={()=>void panes.close("chat")}/>}/>
          </CodevalancheStudioPaneWorkspace>
        </div>
      }
      const summaries=ids=>ids.map(id=>({id}))
      function App(){const [selected,setSelected]=useState({workspace:{id:"w1"},selectedConversationId:"c1",conversationSummaries:summaries(["c1","c2"])});
        window.__select=(conversationId,ids=["c1","c2"],workspaceId="w1")=>setSelected({workspace:{id:workspaceId},selectedConversationId:conversationId,conversationSummaries:summaries(ids)});
        // The queue authority's accepted creation of a New task, as AgentChatContainer delivers it.
        window.__materialize=(fromConversationId,toConversationId,workspaceId="w1")=>acceptCodevalancheBrowserDraftMaterialization({workspaceId,fromConversationId,toConversationId});
        useEffect(()=>{window.__ready=true},[]);return <Shell selected={selected}/>}
      window.addEventListener("error",e=>console.error(e.error?.stack));
      createRoot(document.getElementById("root")).render(<App/>);`
}
