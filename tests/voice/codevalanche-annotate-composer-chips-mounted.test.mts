import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { createRequire } from "node:module"
import test from "node:test"
import ts from "typescript"
import { buildSync } from "esbuild"
import { chromium, type Locator, type Page } from "@playwright/test"

import { buildCodevalanchePreviewInspectorOverlayScript, injectCodevalanchePreviewInspectorOverlay } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"
import { formatStudioChatPromptForDisplay } from "../../app/studio/_components/previewAnnotationDisplay.ts"
// Lot E — E1 (R2 Phase 0): container slices found by name.
import { sliceSourceFunction } from "../helpers/agentChatContainerSources.mts"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"

/**
 * Annotate works like Claude (owner decision 2026-09-25), mounted in headless
 * Chromium from the real modules: the real InspectorContainer (annotate mode's
 * controller), the real chip store and context, the real composer chip strip,
 * the real send orchestration and the real transcript chips. The harness plays
 * only what it must: the chat container's textarea and Send (with the same
 * steps `submitAnnotatedComposerTurn` takes: send, then clear the sent chips
 * and the words), the shell's native-tab relay, and the workspace file probe.
 *
 * Both transports are exercised: a native tab (`evalScript` records every
 * script; the test plays the relay by emitting `inspector` frames) and the
 * preview tab (a real same-origin iframe that records what the host posts and
 * posts frames back like the overlay does).
 */

const root = path.resolve(import.meta.dirname, "../..")
const runtimeRequire = createRequire(import.meta.url)
const compile = (source: string) => ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} }).outputText

const EXTERNAL_URL = "https://example.com/pricing"
const EXTERNAL_KEY = `native|tab-a|${EXTERNAL_URL}`
const PREVIEW_URL = "http://127.0.0.1:5173"
const PREVIEW_KEY = `ws|launch-1|${PREVIEW_URL}`
/** A real 1x1 PNG, so the chip picture decodes and is visible. */
const PNG_1X1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

type MountOptions = {
  native?: boolean
  screenshots?: "always" | "never" | "ask"
  runtimeKind?: "vite" | "next" | "static" | null
  /** Workspace paths the file probe answers "present" for. */
  presentFiles?: string[]
  surfaceActive?: boolean
  /** Annotation wave 1: the shell pictures the native tab (a 400x200 picture, red left half). */
  stallCapture?: boolean
  withoutWorkspace?: boolean
  realCapture?: boolean
  /** The preview is a sandboxed page with the real overlay in it, and this script of its own. */
  livePage?: string
}

const LIVE_PAGE_URL = "http://127.0.0.1/annotate-live-page"
const LIVE_PAGE = `<!doctype html><html><body style="margin:0;font:16px system-ui">
<section id="card" style="margin:30px"><div id="row"><button id="buy" type="button" style="font-size:14px">Buy now</button> <button id="later" type="button">Later</button></div></section>`

async function mount(t: { after(callback: () => Promise<void>): void }, options: MountOptions = {}): Promise<Page> {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  // No double quotes: this is the value of a double-quoted srcdoc attribute.
  const iframeDocument = [
    "<!doctype html><body><h1>frame</h1><script>",
    "window.received=[];",
    "window.addEventListener('message',function(e){window.received.push(e.data)});",
    "window.emit=function(frame){parent.postMessage(frame,'*')};",
    "parent.postMessage({__codevalanchev2PreviewInspector:true,type:'ready'},'*');",
    "</script></body>",
  ].join("")
  await page.route("http://127.0.0.1/annotate-chips-fixture", (route) => route.fulfill({
    contentType: "text/html",
    body: options.livePage === undefined
      ? `<style>.fixed{position:fixed}.absolute{position:absolute}</style><div id="root"></div><iframe id="preview" srcdoc="${iframeDocument}"></iframe>`
      : `<style>.fixed{position:fixed}.absolute{position:absolute}</style><div id="root"></div><iframe id="preview" sandbox="allow-scripts" style="border:0;width:900px;height:420px" src="${LIVE_PAGE_URL}"></iframe>`,
  }))
  await page.route(LIVE_PAGE_URL, (route) => route.fulfill({
    contentType: "text/html",
    body: injectCodevalanchePreviewInspectorOverlay(`${LIVE_PAGE}<script>${options.livePage ?? ""}</script></body></html>`),
  }))
  await page.goto("http://127.0.0.1/annotate-chips-fixture")
  const modules: Record<string, string> = {}
  for (const [id, file] of Object.entries({ react: "react.development.js", "react/jsx-runtime": "react-jsx-runtime.development.js", "react-dom": "react-dom.development.js", "react-dom/client": "react-dom-client.development.js", scheduler: "scheduler.development.js" })) {
    const packageName = id.startsWith("react-dom") ? "react-dom" : id.startsWith("react/") ? "react" : id
    modules[id] = await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)), "cjs", file), "utf8")
  }
  for (const [id, file] of Object.entries({
    inspector: "app/studio/_components/containers/InspectorContainer.tsx",
    noteCard: "app/studio/_components/CodevalancheStudioAnnotationNoteCard.tsx",
    noteStore: "app/studio/_components/containers/useStudioAnnotationNote.ts",
    pagePointer: "app/studio/_components/containers/useStudioAnnotationPagePointer.ts",
    overlayStyles: "lib/ui/overlay-styles.ts",
    placeElement: "lib/ui/place-element.ts",
    // The Studio note card paints its pin with the shared colours.
    paintedColors: "lib/ui/painted-colors.ts",
    chipStore: "app/studio/_components/containers/useStudioAnnotationChips.ts",
    composerChips: "app/studio/_components/CodevalancheStudioComposerAnnotationChips.tsx",
    transcriptChips: "app/studio/_components/CodevalancheStudioAnnotatedUserTurn.tsx",
    inlineChip: "app/studio/_components/InlineChip.tsx",
    chipStyles: "lib/ui/inline-chip-styles.ts",
    chips: "lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts",
    protocol: "lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts",
    binding: "lib/codevalanche/workspace/visual/sourceBinding.ts",
    screenshot: "lib/codevalanche/workspace/workspacePreviewAnnotationScreenshotPolicy.ts",
    turn: "app/studio/_components/containers/agentChatAnnotatedTurn.ts",
    display: "app/studio/_components/previewAnnotationDisplay.ts",
    legacy: "lib/codevalanche/workspace/workspaceConversationPreviewAnnotation.ts",
    slice: "app/studio/_state/studioInspectorSlice.ts",
    // The Figma context block the transcript strips (22 Oct 2026), and the link reader it uses.
    figmaContext: "lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts",
    figmaUrl: "lib/codevalanche/browser/codevalancheFigmaUrl.ts",
    // 88d754fa5 (30 Oct 2026): the transcript also strips the hands-free turn instruction.
    voiceSpokenReply: "lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts",
    // d2b9b0219 (1.1.36 bug 12): what a composer chip's popover lists. Real module (type-only import).
    chipDetails: "app/studio/_components/codevalancheStudioAnnotationChipDetails.ts",
    // SOL-24n 0010: the inspector's Files read follows the open agent conversation.
    agentCopyScope: "app/studio/_components/codevalancheStudioAgentCopyScope.ts",
    workspaceRequest: "app/studio/_components/codevalancheStudioWorkspaceRequest.ts",
    routeRequest: "lib/client-runtime/codevalancheRouteRequest.ts",
    workspaceRoutes: "lib/generated/contracts/workspace-routes/index.ts",
    // Pages (14 Dec 2026): a chip that points at a page reads the page link.
    pageLink: "lib/codevalanche/workspace/codevalanchePageLink.ts",
    // Pages (14 Dec 2026): a page's text in a turn is fenced as untrusted data.
    untrustedEnvelope: "lib/agent/codevalancheUntrustedDataEnvelope.ts",
    pageCommentTurn: "lib/desktop/codevalanchePageCommentTurn.ts",
    limitScalars: "lib/limitUnicodeScalars.ts",
    wireConstants: "lib/generated/contracts/wire-constants/wire-constants.ts",
    annotateShortcut: "app/studio/_components/codevalancheStudioBrowserAnnotateShortcut.ts",
    realCrop: "lib/codevalanche/workspace/workspacePreviewAnnotationRealCrop.ts",
  })) modules[id] = compile(await fs.readFile(path.join(root, file), "utf8"))
  // The Files probe is read with the generated contract, which brings the real zod.
  modules["../../../lib/generated/contracts/workspace-routes/file-snapshot-replies.ts"] = buildSync({
    entryPoints: [path.join(root, "lib/generated/contracts/workspace-routes/file-snapshot-replies.ts")], bundle: true, format: "cjs", write: false,
  }).outputFiles[0].text
  modules["./codevalancheStudioAnnotationChipDetails.ts"] = `module.exports=require("chipDetails");`
  // d2b9b0219: a chip opens the shared AnchoredPopover (Radix Popper, covered by its own library tests).
  // Here it is a plain double: the chip stays the child as rendered, a click that the chip did not
  // cancel (the x cancels) toggles a dialog with the real popover content and its real rows.
  modules["@/components/ui/anchored-popover"] = `const React=require('react');
    exports.AnchoredPopover=({children,content,label,testId})=>{const[open,setOpen]=React.useState(false);
      return React.createElement(React.Fragment,null,
        React.cloneElement(children,{onClick:(event)=>{children.props.onClick?.(event);if(!event.defaultPrevented)setOpen(value=>!value);}}),
        open?React.createElement('div',{role:'dialog','aria-label':label,'data-testid':testId},content):null);};
    exports.PropertyList=({rows,testId})=>React.createElement('dl',{'data-testid':testId},rows.map(row=>React.createElement('div',{key:row.id,'data-row':row.id},React.createElement('dt',null,row.name),React.createElement('dd',null,row.value))));`
  const aliases: Record<string, string> = {
    "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts": "protocol",
    "./workspacePreviewInspectorProtocol.ts": "protocol",
    "@/lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts": "chips",
    "../../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts": "chips",
    "../../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts": "chips",
    "./workspacePreviewAnnotationChips.ts": "chips",
    "@/lib/codevalanche/workspace/visual/sourceBinding.ts": "binding",
    "./visual/sourceBinding.ts": "binding",
    "../CodevalancheStudioAnnotationNoteCard": "noteCard",
    "./useStudioAnnotationNote.ts": "noteStore",
    "./useStudioAnnotationPagePointer.ts": "pagePointer",
    "./containers/useStudioAnnotationPagePointer.ts": "pagePointer",
    "./containers/useStudioAnnotationNote.ts": "noteStore",
    "@/lib/ui/overlay-styles": "overlayStyles",
    "@/lib/ui/place-element": "placeElement",
    "@/lib/ui/painted-colors.ts": "paintedColors",
    "@/app/studio/_components/containers/useStudioAnnotationChips.ts": "chipStore",
    "../../../../lib/codevalanche/workspace/workspacePreviewAnnotationScreenshotPolicy.ts": "screenshot",
    "../../../../lib/localization/codevalancheStudioLocalization.ts": "localization",
    "@/lib/localization/codevalancheStudioLocalization.ts": "localization",
    "@/lib/ui/inline-chip-styles": "chipStyles",
    "./InlineChip": "inlineChip",
    "../../../lib/codevalanche/workspace/workspaceConversationPreviewAnnotation.ts": "legacy",
    "../../../lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts": "figmaContext",
    "./codevalancheFigmaUrl.ts": "figmaUrl",
    "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": "voiceSpokenReply",
    "../codevalancheStudioAgentCopyScope.ts": "agentCopyScope",
    "./codevalancheStudioAgentCopyScope.ts": "agentCopyScope",
    "../codevalancheStudioWorkspaceRequest.ts": "workspaceRequest",
    "../../../lib/client-runtime/codevalancheRouteRequest.ts": "routeRequest",
    "../../../lib/generated/contracts/workspace-routes/index.ts": "workspaceRoutes",
    "./codevalanchePageLink.ts": "pageLink",
    "../codevalancheStudioBrowserAnnotateShortcut.ts": "annotateShortcut",
    "@/lib/codevalanche/workspace/workspacePreviewAnnotationRealCrop.ts": "realCrop",
    "../../agent/codevalancheUntrustedDataEnvelope.ts": "untrustedEnvelope",
    "../agent/codevalancheUntrustedDataEnvelope.ts": "untrustedEnvelope",
    "../../desktop/codevalanchePageCommentTurn.ts": "pageCommentTurn",
    "../limitUnicodeScalars.ts": "limitScalars",
    "../generated/contracts/wire-constants/wire-constants.ts": "wireConstants",
    "../codevalanche/workspace/codevalanchePageLink.ts": "pageLink",
  }
  // The envelope's fence id only reads; the page has no node:crypto.
  modules["node:crypto"] = `exports.randomBytes=(size)=>{const bytes=crypto.getRandomValues(new Uint8Array(size));return {toString:()=>Array.from(bytes,(byte)=>byte.toString(16).padStart(2,'0')).join('')}};`
  for (const [id, target] of Object.entries(aliases)) modules[id] = `module.exports=require(${scriptLiteral(target)});`
  modules["@/components/ui/button"] = `const React=require('react');exports.Button=({variant,size,...props})=>React.createElement('button',props);`
  modules["@/components/ui/input"] = `const React=require('react');exports.Input=({variant,...props})=>React.createElement('input',props);`
  modules["@/components/ui/textarea"] = `const React=require('react');exports.Textarea=({variant,...props})=>React.createElement('textarea',props);`
  // A chip no longer opens this viewer (1.1.36 bug 12: a popover instead); the stub only records
  // that nothing hands it an attachment.
  modules["./CodevalancheStudioChatAttachmentPreviewDialog"] = `const React=require('react');exports.CodevalancheStudioChatAttachmentPreviewDialog=(props)=>React.createElement('div',{role:'dialog','data-testid':'attachment-preview','data-kind':props.attachment.kind,'data-file-name':props.attachment.fileName,'data-preview-url':props.attachment.previewUrl||''},props.caption,React.createElement('button',{type:'button','data-testid':'attachment-preview-close',onClick:props.onClose},'close'));`
  modules["./codevalancheStudioChatPanelModel"] = `exports.ATTACHMENT_PREVIEW_MIN_ZOOM=0.5;exports.ATTACHMENT_PREVIEW_MAX_ZOOM=2;exports.ATTACHMENT_PREVIEW_ZOOM_STEP=0.25;`
  modules["lucide-react"] = `const React=require('react');module.exports=new Proxy({}, {get:(_,name)=>()=>React.createElement('span',{'data-icon':String(name)})});`
  modules["@/components/ui/icons"] = modules["lucide-react"]
  // The key, and the values when there are any, so the test reads what was said.
  modules.localization = `exports.translateCodevalancheStudio=(key,values)=>values?key+' '+JSON.stringify(values):key;`
  modules["@/app/studio/_components/useCodevalancheDesktopBrowserSettings"] = `exports.useCodevalancheDesktopBrowserSettings=()=>({annotationScreenshots:globalThis.annotationScreenshots});`
  modules["@/lib/codevalanche/workspace/workspacePreviewInspector.ts"] = `exports.buildCodevalanchePreviewInspectorOverlayScript=()=>'';exports.buildCodevalanchePreviewInspectorHostMessageScript=message=>JSON.stringify(message);`
  modules.entry = compile(`
    const React=require('react'),{createRoot}=require('react-dom/client');
    const {InspectorContainer}=require('inspector');
    const {StudioAnnotationChipsContext,useStudioAnnotationChips}=require('chipStore');
    const {CodevalancheStudioComposerAnnotationChips}=require('composerChips');
    const {CodevalancheStudioAnnotatedUserTurnChips,pairCodevalancheAnnotatedTurnImages}=require('transcriptChips');
    const {submitAgentChatAnnotatedTurn}=require('turn');
    const {readStudioAnnotatedTurnForDisplay}=require('display');
    const slice=require('slice');
    const options=${scriptLiteral(options)};
    globalThis.annotationScreenshots=options.screenshots??'always';
    const present=new Set(options.presentFiles??[]);
    const probes=[];
    // The workspace's bounded file probe (files/status), answered from the fixture.
    globalThis.fetch=((original)=>async(url,init)=>{
      const text=String(url);
      if(text.startsWith('data:'))return original(url,init);
      const match=/\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/files\\/status\\?path=(.*)$/.exec(text);
      if(!match)throw new Error('unexpected fetch '+text);
      const filePath=decodeURIComponent(match[2]);probes.push(filePath);
      return new Response(JSON.stringify({ok:true,path:filePath,probe:{state:present.has(filePath)?'present':'absent'}}),{status:200});
    })(globalThis.fetch.bind(globalThis));
    const turns=[],scripts=[],listeners=new Set(),installs=new Map(),notices=[];
    const nativeEval=async(tabId,script)=>{scripts.push({tabId,script});return {ok:true}};
    const subscribe=(listener)=>{listeners.add(listener);return ()=>listeners.delete(listener)};
    const iframeRef={current:document.getElementById('preview')};
    function App(){
      const native=options.native!==false;
      const [props,setProps]=React.useState({conversation:'conv-a',tabId:'tab-a',url:'${EXTERNAL_URL}',previewKey:native?'${EXTERNAL_KEY}':'${PREVIEW_KEY}',surfaceActive:options.surfaceActive,refreshKey:0});
      const [state,dispatch]=React.useReducer((state,action)=>slice.reduceStudioInspector({inspector:state},action).inspector,{...slice.createInitialStudioInspectorState(),mode:'annotate'});
      const [transcript,setTranscript]=React.useState([]);
      const inputRef=React.useRef(null);
      const conversationKey='ws:'+props.conversation;
      const store=useStudioAnnotationChips({conversationKey,onAdded:()=>inputRef.current&&inputRef.current.focus(),onNotice:(message)=>notices.push(message)});
      const session=native?null:{status:'running',url:'${PREVIEW_URL}',workspaceId:'ws',launchId:'launch-1',runtimeKind:options.runtimeKind??null,sourceEntrypoint:options.runtimeKind==='static'?'index.html':null};
      async function send(event){
        event.preventDefault();
        const message=inputRef.current.value;
        const outcome=await submitAgentChatAnnotatedTurn({
          message,chips:store.read(conversationKey),includeAskedPictures:store.readIncludePictures(conversationKey),setError:(error)=>notices.push(error),
          submit:async(turn)=>{
            const attachments=turn.files.map(file=>({fileName:file.name,mimeType:file.type,sizeBytes:file.size,kind:'image',previewUrl:URL.createObjectURL(file)}));
            turns.push({prompt:turn.prompt,keys:Object.keys(turn).sort(),files:turn.files.map(file=>file.name)});
            // The transcript records the turn as sent: its prompt (FX, 2026-09-25).
            setTranscript(value=>[...value,{body:turn.prompt,attachments}]);
            return {accepted:true,admitted:'started',turnId:'draft-'+turns.length};
          },
        });
        // What the chat container does once a turn was admitted.
        if(outcome.kind==='sent'){store.clear(conversationKey,outcome.chipIds,outcome.submission.turnId);inputRef.current.value='';}
      }
      globalThis.harness={
        read:()=>({state,turns,scripts,notices,probes,chips:store.read(conversationKey).map(chip=>({id:chip.id,label:chip.label,note:chip.note??null,image:Boolean(chip.image),source:chip.source,previewKey:chip.previewKey,pageUrl:chip.pageUrl}))}),
        set:patch=>setProps(value=>({...value,...patch})),
        navigate:(url)=>setProps(value=>({...value,url,refreshKey:value.refreshKey+1,
          previewKey:require('protocol').buildCodevalancheNativeAnnotationSessionKey({tabId:value.tabId,url})})),
        // What AgentChatContainer does on an explicit New task for that draft (H-A8).
        previewKey:()=>props.previewKey,
        pickIds:()=>store.read(conversationKey).map(chip=>chip.evidence.pickId),
        selectors:()=>store.read(conversationKey).map(chip=>chip.evidence.selector),
        tweaks:()=>store.read(conversationKey).map(chip=>chip.tweaks??[]),
        forget:key=>store.forget(key),
        settle:(key,id,success=true)=>store.settleSent(key,id,success),
        emit:(tabId,payload,pressed=true)=>listeners.forEach(listener=>listener({type:'inspector',tabId,payload,pressed})),
      };
      const capture=options.realCapture?async()=>{globalThis.captures=(globalThis.captures||0)+1;if(options.stallCapture)return new Promise(()=>{});const canvas=document.createElement('canvas');canvas.width=400;canvas.height=200;const context=canvas.getContext('2d');context.fillStyle='rgb(0,0,255)';context.fillRect(0,0,400,200);context.fillStyle='rgb(255,0,0)';context.fillRect(0,0,200,200);return canvas.toDataURL('image/png')}:undefined;
      const transport=native?{tabId:props.tabId,url:props.url,evalScript:nativeEval,onUserBrowserEvent:subscribe,overlayInstalls:installs,capture}:null;
      return React.createElement('div',null,
        React.createElement(StudioAnnotationChipsContext.Provider,{value:store.sink},
          React.createElement('section',{'data-testid':'browser-panel'},
            React.createElement(InspectorContainer,{
              key:native?'native:'+props.tabId:'preview',
              state,dispatch,previewIframeRef:iframeRef,session,nativeTransport:transport,
              annotationPreviewKey:props.previewKey,annotationWorkspaceId:options.withoutWorkspace?null:'ws',
              refreshKey:props.refreshKey,surfaceActive:props.surfaceActive,previewInspectorEnabled:true,
            }))),
        React.createElement('form',{'data-testid':'composer',onSubmit:send},
          React.createElement(CodevalancheStudioComposerAnnotationChips,{chips:store.chips,onRemove:store.remove,includePictures:store.includePictures,onIncludePicturesChange:store.setIncludePictures}),
          React.createElement('textarea',{'data-testid':'composer-input',ref:inputRef}),
          React.createElement('button',{type:'submit','data-testid':'composer-send'},'Send')),
        React.createElement('div',{'data-testid':'transcript'},transcript.map((entry,index)=>{
          const turn=readStudioAnnotatedTurnForDisplay(entry.body);
          const paired=turn?pairCodevalancheAnnotatedTurnImages(turn,entry.attachments):null;
          return React.createElement('article',{key:index,'data-testid':'transcript-turn'},
            turn?React.createElement(CodevalancheStudioAnnotatedUserTurnChips,{turn,images:paired.byNumber,onPreviewAttachment:()=>undefined}):null,
            React.createElement('p',{'data-testid':'transcript-words'},turn?turn.message:entry.body));
        })));
    }
    createRoot(document.getElementById('root')).render(React.createElement(App));
  `)
  const factories = Object.entries(modules).map(([id, source]) => `${scriptLiteral(id)}:function(module,exports,require,process){\n${source}\n}`).join(",")
  const pageFailure = page.waitForEvent("pageerror").then((error) => { throw error })
  const ready = page.addScriptTag({ content: `(()=>{const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;if(!factories[id])throw Error('missing '+id);factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();` })
    .then(() => page.waitForFunction(`Boolean(globalThis.harness)`))
  await Promise.race([ready, pageFailure])
  await settle(page)
  return page
}

type HarnessState = {
  state: { mode: string | null }
  turns: Array<{ prompt: string; keys: string[]; files: string[] }>
  scripts: Array<{ tabId: string; script: string }>
  notices: string[]
  probes: string[]
  chips: Array<{ id: string; label: string; note: string | null; image: boolean; source: { path: string } | null }>
}

const read = (page: Page) => page.evaluate(`globalThis.harness.read()`) as Promise<HarnessState>
const settle = (page: Page) => page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`)
/** The host messages a native tab received, parsed back from the recorded scripts. */
function hostMessagesTo(state: HarnessState, tabId: string) {
  return state.scripts
    .filter((entry) => entry.tabId === tabId)
    .map((entry) => JSON.parse(entry.script.slice(entry.script.indexOf("{"))) as Record<string, unknown>)
}
function evidence(overrides: Record<string, unknown> = {}) {
  return {
    ariaLabel: null, className: "cta", componentId: null, id: null, pageRoute: "/pricing", previewKey: EXTERNAL_KEY,
    rect: { height: 40, left: 10, top: 10, width: 300 }, role: null, selector: "main > button", sourceBinding: null,
    tagName: "button", text: "Buy", viewport: { devicePixelRatio: 1, height: 800, scrollX: 0, scrollY: 0, width: 1280 },
    ...overrides,
  }
}
async function pickNative(page: Page, overrides: Record<string, unknown> = {}, tabId = "tab-a") {
  const frame = { __codevalanchev2PreviewInspector: true, type: "element_selected", evidence: evidence(overrides) }
  await page.evaluate(`globalThis.harness.emit(${scriptLiteral(tabId)},${scriptLiteral(frame)})`)
  await settle(page)
}
async function pickInPreview(page: Page, overrides: Record<string, unknown> = {}) {
  // The window sees the press on the page and asks for its pick.
  if (!overrides.replacesPickId) {
    const spot = await page.evaluate(() => {
      const area = document.getElementById("preview")!.getBoundingClientRect()
      for (let y = area.top + 2; y < area.bottom; y += 4) for (let x = area.left + 2; x < area.right; x += 4) {
        if (document.elementFromPoint(x, y)?.contains(document.getElementById("preview"))) return { x, y }
      }
      return null
    })
    assert.ok(spot, "part of the page shows beside the note")
    await page.mouse.click(spot.x, spot.y)
  }
  const frame = { __codevalanchev2PreviewInspector: true, type: "element_selected", evidence: evidence({ previewKey: PREVIEW_KEY, pageRoute: "/", selector: "main > h1", tagName: "h1", text: "A little less on your mind.", ...overrides }) }
  await page.evaluate(`document.getElementById('preview').contentWindow.emit(${scriptLiteral(frame)})`)
  await settle(page)
}
function lastMarkers(state: HarnessState, tabId = "tab-a") {
  const markers = hostMessagesTo(state, tabId).filter((message) => message.type === "set_pins").at(-1) as
    { pins: Array<{ id: string; number: number; selector: string }> } | undefined
  return markers?.pins ?? null
}

/** The person's press where the element is drawn: the window gets it, not the page's frame. */
async function pressAt(page: Page, element: Locator) {
  const area = (await element.boundingBox())!
  await page.mouse.click(area.x + area.width / 2, area.y + area.height / 2)
}
const noteField = (page: Page) => page.getByTestId("codevalanche-annotation-note-field")
const chipNotes = async (page: Page) => (await read(page)).chips.map((chip) => chip.note)
/** The frames the preview page was sent, by type. */
const sentToPreview = async (page: Page, type: string) => (await settle(page), await page.evaluate(`document.getElementById('preview').contentWindow.received`) as Array<Record<string, unknown>>)
  .filter((message) => message?.type === type)

test("a click in annotate mode becomes a chip in the main composer, which takes the keyboard; nothing docks in the Browser panel", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  const chip = page.getByTestId("codevalanche-composer-annotation-chip")
  await chip.waitFor()
  assert.equal(await chip.count(), 1)
  // 1.1.36 bug 12: the chip reads the element's tag as markup, then its text.
  assert.equal(await chip.getByTestId("codevalanche-composer-annotation-chip-tag").innerText(), "<button />")
  assert.equal(await chip.getByTestId("codevalanche-composer-annotation-chip-text").innerText(), "Buy")
  assert.equal(await chip.getAttribute("data-chip-number"), "1")
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-testid')`), "composer-input",
    "the composer takes the keyboard so the person can say what to do")
  // The page draws the chip's number, and its pick outline is cleared.
  const state = await read(page)
  assert.deepEqual(lastMarkers(state)?.map((marker) => [marker.number, marker.selector]), [[1, "main > button"]])
  assert.ok(hostMessagesTo(state, "tab-a").some((message) => message.type === "clear_selection"))
  // RETIRED: the mini composer and the pins panel docked above the page.
  assert.equal(await page.getByTestId("browser-panel").innerHTML(), "", "annotate mode renders nothing in the Browser panel")
  for (const retired of ["codevalanche-preview-annotation-dock", "codevalanche-preview-annotation-composer", "codevalanche-preview-annotation-pin-panel"]) {
    assert.equal(await page.getByTestId(retired).count(), 0, retired)
  }
})

test("the chip gets its picture: the page is asked for one crop of that element, and it shows in the chip's details", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  await pickNative(page)
  await page.waitForFunction(`globalThis.harness.read().scripts.some(entry=>entry.script.includes('"capture_pins"'))`, undefined, { timeout: 5_000 })
  const capture = hostMessagesTo(await read(page), "tab-a").find((message) => message.type === "capture_pins") as
    { requestId: string; pins: Array<{ id: string; selector: string; route?: string }> }
  const chipId = (await read(page)).chips[0]?.id
  assert.deepEqual(capture.pins, [{ id: chipId, selector: "main > button", route: "/pricing" }])
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(chipId)},dataUrl:'${PNG_1X1}'})`)
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  await waitForChipPictures(page, 1)
  assert.equal((await read(page)).chips[0]?.image, true)
  const details = await openChipDetails(page)
  assert.match(String(await details.getByTestId("codevalanche-composer-annotation-chip-image").getAttribute("src")), /^blob:/u, "the chip's details show that crop")
})

test("two chips and the person's words go as ONE turn carrying both; the chips, their numbers and the words then leave", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  await pickNative(page)
  await pickNative(page, { selector: "header > h1", tagName: "h1", text: "Plans", rect: { height: 60, left: 20, top: 80, width: 500 } })
  // Answer both crops, as the page would.
  await page.waitForFunction(`globalThis.harness.read().scripts.filter(entry=>entry.script.includes('"capture_pins"')).length===2`, undefined, { timeout: 5_000 })
  for (const capture of hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "capture_pins") as Array<{ requestId: string; pins: Array<{ id: string }> }>) {
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0].id)},dataUrl:'${PNG_1X1}'})`)
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  }
  await waitForChipPictures(page, 2)
  assert.deepEqual(lastMarkers(await read(page))?.map((marker) => marker.number), [1, 2])

  await page.getByTestId("composer-input").fill("Make the button match the heading.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  await settle(page)
  const after = await read(page)
  assert.equal(after.turns.length, 1, "one turn, not one per element")
  const [turn] = after.turns
  assert.match(turn.prompt, /^Make the button match the heading\.$/m)
  assert.match(turn.prompt, /^\[1\] button "Buy"$/m)
  assert.match(turn.prompt, /^- selector: main > button$/m)
  assert.match(turn.prompt, /^\[2\] h1 "Plans"$/m)
  assert.match(turn.prompt, /^- selector: header > h1$/m)
  assert.match(turn.prompt, /^- url: https:\/\/example\.com\/pricing$/m)
  assert.doesNotMatch(turn.prompt, /outside this project|Follow the message/, "#160: no sentence of Codevalanche's")
  assert.deepEqual(turn.files, ["annotation-1.png", "annotation-2.png"])
  // The turn is its prompt, nothing shorter (a native harness is given the
  // turn's display text as the turn); the transcript reads it back as chips.
  assert.deepEqual(turn.keys, ["files", "prompt"])
  assert.equal(formatStudioChatPromptForDisplay(turn.prompt), 'Make the button match the heading.\n\n[1] button "Buy"\n[2] h1 "Plans"')
  // After the send: no chip and an empty box; the page keeps the numbers as
  // a request being worked on (annotation wave 2, 17 Dec 2026).
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 0)
  assert.deepEqual(lastMarkers(after)?.map((marker) => (marker as { state?: string }).state), ["working", "working"])
  assert.equal(await page.getByTestId("composer-input").inputValue(), "")
})

test("owner 14 Oct (0.2.9416): the host asks for the crop of THIS pick and draws its number there; the page knows to freeze it", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  const enabled = hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "set_enabled" && message.enabled === true)
  assert.ok(enabled.length > 0 && enabled.every((message) => message.screenshots === true),
    "a host that will ask for crops tells the page, so it clones the page the moment of each pick")
  const box = { left: 30, top: 520, width: 292, height: 132 }
  await pickNative(page, { pickId: "pick-7", box, selector: "section", tagName: "section", text: "Free To Spend 15.469,07 RSD" })
  await page.waitForFunction(`globalThis.harness.read().scripts.some(entry=>entry.script.includes('"capture_pins"'))`, undefined, { timeout: 5_000 })
  const state = await read(page)
  const capture = hostMessagesTo(state, "tab-a").find((message) => message.type === "capture_pins") as { pins: Array<Record<string, unknown>> }
  assert.deepEqual(capture.pins, [{ id: state.chips[0]?.id, selector: "section", route: "/pricing", pickId: "pick-7" }])
  assert.deepEqual(lastMarkers(state), [{ id: state.chips[0]?.id, number: 1, selector: "section", route: "/pricing", pickId: "pick-7" }])

  const never = await mount(t, { screenshots: "never" })
  const off = hostMessagesTo(await read(never), "tab-a").filter((message) => message.type === "set_enabled" && message.enabled === true)
  assert.ok(off.length > 0 && off.every((message) => message.screenshots === false), "under \"never\" no page is cloned unasked")
})

// 1.1.36 bug 12 (owner, 8 Nov 2026): the chip no longer carries its picture inline; the picture sits in the
// chip's details popover. "The chip has its picture" is the chip's own state; opening the chip shows it.
async function waitForChipPictures(page: Page, count: number) {
  await page.waitForFunction(`globalThis.harness.read().chips.filter(chip=>chip.image).length===${count}`, undefined, { timeout: 5_000 })
}
async function openChipDetails(page: Page, index = 0) {
  await page.getByTestId("codevalanche-composer-annotation-chip").nth(index).click()
  const details = page.getByTestId("codevalanche-composer-annotation-popover")
  await details.waitFor({ timeout: 2_000 })
  return details
}

async function answerCrop(page: Page) {
  await page.waitForFunction(`globalThis.harness.read().scripts.some(entry=>entry.script.includes('"capture_pins"'))`, undefined, { timeout: 5_000 })
  const capture = hostMessagesTo(await read(page), "tab-a").find((message) => message.type === "capture_pins") as
    { requestId: string; pins: Array<{ id: string }> }
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0]!.id)},dataUrl:'${PNG_1X1}'})`)
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  await waitForChipPictures(page, 1)
}

// 1.1.36 bug 12 (owner, 8 Nov 2026) replaced report 18's attachment viewer: a chip opens a small popover
// above it -- never a full-screen viewer -- with the picture and Element, Text, Page and Size. The popover's
// own opening (hover, Enter/Space, Escape) is the shared AnchoredPopover's, covered by
// tests/components/codevalanche-annotation-chip-popover-mounted.test.mts; here the chip's side of it.
test("bug 12: a chip opens its details - its picture and what was marked - never the attachment viewer, and its x only removes", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  await pickNative(page)
  await answerCrop(page)
  const chip = page.getByTestId("codevalanche-composer-annotation-chip")
  assert.equal(await chip.getAttribute("role"), "button", "the chip is an action")
  assert.equal(await chip.getAttribute("tabindex"), "0")
  assert.match(String(await chip.getAttribute("aria-label")), /^studio\.previewAnnotation\.chip\.openDetails /)
  const details = await openChipDetails(page)
  assert.match(String(await details.getByTestId("codevalanche-composer-annotation-chip-image").getAttribute("src")), /^blob:/u, "the chip's own picture")
  const rows = await details.getByTestId("codevalanche-composer-annotation-rows").innerText()
  assert.match(rows, /studio\.previewAnnotation\.popover\.element\s+<button \/>/u)
  assert.match(rows, /Buy/u)
  assert.match(rows, /300\s*[x×]\s*40/u)
  assert.match(rows, /example\.com\/pricing/u)
  assert.equal(await page.getByTestId("attachment-preview").count(), 0, "no attachment viewer opens")
  await chip.click()
  await details.waitFor({ state: "detached" })
  await page.getByTestId("codevalanche-composer-annotation-chip-remove").click()
  await settle(page)
  assert.equal(await chip.count(), 0)
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-popover").count(), 0, "removing opens nothing")
  assert.equal(await page.getByTestId("attachment-preview").count(), 0, "removing opens nothing")
})

test("bug 12: a chip without a picture opens what was marked, and no picture is invented", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  const chip = page.getByTestId("codevalanche-composer-annotation-chip")
  assert.match(String(await chip.getAttribute("aria-label")), /^studio\.previewAnnotation\.chip\.openDetails /)
  const details = await openChipDetails(page)
  assert.equal(await details.getByTestId("codevalanche-composer-annotation-chip-image").count(), 0, "no picture is invented")
  assert.match(await details.getByTestId("codevalanche-composer-annotation-rows").innerText(), /studio\.previewAnnotation\.popover\.element\s+<button \/>/u)
})

test("removing a chip takes its number off the page and renumbers the rest", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  await pickNative(page, { selector: "footer > a", tagName: "a", text: "Contact" })
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 2)
  await page.getByTestId("codevalanche-composer-annotation-chip-remove").first().click()
  await settle(page)
  const chips = page.getByTestId("codevalanche-composer-annotation-chip")
  assert.equal(await chips.count(), 1)
  assert.equal(await chips.first().getByTestId("codevalanche-composer-annotation-chip-tag").innerText(), "<a />")
  assert.equal(await chips.first().getByTestId("codevalanche-composer-annotation-chip-text").innerText(), "Contact")
  assert.equal(await chips.first().getAttribute("data-chip-number"), "1")
  assert.deepEqual(lastMarkers(await read(page))?.map((marker) => [marker.number, marker.selector]), [[1, "footer > a"]])
  // Clicking the same element again adds nothing.
  await pickNative(page, { selector: "footer > a", tagName: "a", text: "Contact" })
  assert.equal(await chips.count(), 1)
})

test("the transcript shows the turn's chips compactly: number, picture, label - never the raw fields", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  await pickNative(page)
  await page.waitForFunction(`globalThis.harness.read().scripts.some(entry=>entry.script.includes('"capture_pins"'))`, undefined, { timeout: 5_000 })
  const capture = hostMessagesTo(await read(page), "tab-a").find((message) => message.type === "capture_pins") as { requestId: string; pins: Array<{ id: string }> }
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0].id)},dataUrl:'${PNG_1X1}'})`)
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  await waitForChipPictures(page, 1)
  await page.getByTestId("composer-input").fill("What font is this?")
  await page.getByTestId("composer-send").click()
  const turn = page.getByTestId("transcript-turn")
  await turn.waitFor({ timeout: 5_000 })
  const chip = turn.getByTestId("studio-chat-message-annotation-chip")
  assert.equal(await chip.count(), 1)
  assert.equal(await chip.getAttribute("data-chip-number"), "1")
  assert.match(await chip.innerText(), /button "Buy"/)
  assert.equal(await turn.getByTestId("studio-chat-message-annotation-chip-image").locator("img").count(), 1, "the chip shows its picture")
  assert.equal(await turn.getByTestId("transcript-words").innerText(), "What font is this?")
  const text = await turn.innerText()
  assert.doesNotMatch(text, /Selector|Route:|Box:|Source|Visual context|Preview annotation|\[1\]/)
})

test("a Vite project's preview: the agent prompt names no invented source file", async (t) => {
  // The probe would even say yes: a Vite preview is simply never asked about app/page.tsx.
  const page = await mount(t, { native: false, runtimeKind: "vite", screenshots: "never", presentFiles: ["app/page.tsx"] })
  await pickInPreview(page)
  await page.getByTestId("codevalanche-composer-annotation-chip").waitFor()
  await page.getByTestId("composer-input").fill("A little smaller, please.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const after = await read(page)
  const prompt = after.turns[0].prompt
  assert.match(prompt, /^\[1\] h1 "A little less on your mind\."$/m)
  assert.match(prompt, /^- url: http:\/\/127\.0\.0\.1:5173\/$/m)
  // #160: element data only, no sentence of Codevalanche's.
  assert.doesNotMatch(prompt, /own pages|do not only describe|The person marked/)
  assert.doesNotMatch(prompt, /app\/page\.tsx|^- source:|Source binding|route_inferred/m)
  assert.equal(after.probes.includes("app/page.tsx"), false, "no route file is guessed for a Vite project")
})

test("a Next.js preview names the route's page file, and only because the workspace has it", async (t) => {
  const page = await mount(t, { native: false, runtimeKind: "next", screenshots: "never", presentFiles: ["app/page.tsx"] })
  await pickInPreview(page)
  await page.waitForFunction(`globalThis.harness.read().chips[0]?.source?.path==='app/page.tsx'`, undefined, { timeout: 5_000 })
  await page.getByTestId("composer-input").fill("Smaller.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  assert.match((await read(page)).turns[0].prompt, /^- source: app\/page\.tsx$/m)

  const absent = await mount(t, { native: false, runtimeKind: "next", screenshots: "never", presentFiles: [] })
  await pickInPreview(absent)
  await absent.waitForFunction(`globalThis.harness.read().probes.length>=6`, undefined, { timeout: 5_000 })
  await absent.getByTestId("composer-input").fill("Smaller.")
  await absent.getByTestId("composer-send").click()
  await absent.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  assert.doesNotMatch((await read(absent)).turns[0].prompt, /^- source:|app\/page/m, "a file the workspace does not have is never named")
})

test("chips belong to their conversation", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 1)
  await page.evaluate(`globalThis.harness.set({conversation:'conv-b'})`)
  await settle(page)
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 0)
  assert.deepEqual(lastMarkers(await read(page)), [], "another conversation's chips are not drawn")
  await page.evaluate(`globalThis.harness.set({conversation:'conv-a'})`)
  await settle(page)
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 1)
})

test("a pick from a page that changed underneath is refused aloud and adds nothing", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page, { previewKey: "native|tab-a|https://example.com/old" })
  const after = await read(page)
  assert.equal(after.chips.length, 0)
  assert.deepEqual(after.notices, ["studio.previewAnnotation.stalePage"])
})

test("D1: a preview document that reloads hears annotate mode and the chip numbers again when it says ready", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(page)
  await page.evaluate(`document.getElementById('preview').contentWindow.location.reload()`)
  await page.waitForFunction(`(document.getElementById('preview').contentWindow.received||[]).some(m=>m&&m.type==='set_pins'&&m.pins.length===1)`, undefined, { timeout: 5_000 })
  const received = await page.evaluate(`document.getElementById('preview').contentWindow.received`) as Array<Record<string, unknown>>
  const enabled = received.find((message) => message?.type === "set_enabled")
  assert.ok(enabled, "the reloaded document must be told annotate mode is on - it starts switched off")
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.previewKey, PREVIEW_KEY)
  // Report 17: the overlay is told how the host shows the page, so its hover
  // label stays at the host's UI size (no Fit scale passed here: 1).
  assert.deepEqual(enabled.display, { devicePixelRatio: 1, frameScale: 1 })
  const markers = received.filter((message) => message?.type === "set_pins").at(-1) as { pins: Array<{ number: number; selector: string }> }
  assert.deepEqual(markers.pins.map((marker) => [marker.number, marker.selector]), [[1, "main > h1"]])
})

test("D1: the preview tab kept mounted behind a native tab is switched off and adds nothing", async (t) => {
  const page = await mount(t, { native: false, surfaceActive: false, screenshots: "never" })
  await page.evaluate(`document.getElementById('preview').contentWindow.location.reload()`)
  await page.waitForFunction(`(document.getElementById('preview').contentWindow.received||[]).some(m=>m&&m.type==='set_enabled')`, undefined, { timeout: 5_000 })
  const received = await page.evaluate(`document.getElementById('preview').contentWindow.received`) as Array<Record<string, unknown>>
  assert.ok(received.filter((message) => message?.type === "set_enabled").every((message) => message.enabled === false),
    "a surface that is not on screen must not capture clicks")
  await pickInPreview(page)
  assert.equal((await read(page)).chips.length, 0)
})

test("D2: leaving a native tab switches its page off", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  assert.ok(hostMessagesTo(await read(page), "tab-a").some((message) => message.type === "set_enabled" && message.enabled === true))
  await page.evaluate(`globalThis.harness.set({tabId:'tab-b',url:'https://example.com/other',previewKey:'native|tab-b|https://example.com/other'})`)
  await settle(page)
  const after = await read(page)
  const last = hostMessagesTo(after, "tab-a").at(-1)
  assert.ok(last, "tab A must be spoken to when it loses the screen")
  assert.equal(last.type, "set_enabled")
  assert.equal(last.enabled, false, "its press handler would otherwise keep swallowing the page's clicks")
  assert.ok(hostMessagesTo(after, "tab-b").some((message) => message.type === "set_enabled" && message.enabled === true))
})

test("D11: with screenshots off the page is never asked for a crop", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  await page.getByTestId("composer-input").fill("Bolder.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const after = await read(page)
  assert.equal(hostMessagesTo(after, "tab-a").filter((message) => message.type === "capture_pins").length, 0)
  assert.deepEqual(after.turns[0].files, [])
  assert.doesNotMatch(after.turns[0].prompt, /Visual context|^- image:/m)
})

test("the chat message renders a sent turn's chips through the same reader and component", async () => {
  // ChatMessage (the transcript row) is too wide to mount here; its wiring is
  // one reader and one component, both mounted above.
  const timeline = await fs.readFile(path.join(root, "app/studio/_components/CodevalancheStudioChatTimeline.tsx"), "utf8")
  assert.match(timeline, /readStudioAnnotatedTurnForDisplay\(input\.body\)/)
  assert.match(timeline, /pairCodevalancheAnnotatedTurnImages\(annotatedTurn, attachments\)/)
  assert.match(timeline, /<CodevalancheStudioAnnotatedUserTurnChips/)
  const container = await fs.readFile(path.join(root, "app/studio/_components/containers/AgentChatContainer.tsx"), "utf8")
  assert.match(container, /<StudioAnnotationChipsContext\.Provider value=\{annotationChips\.sink\}>/)
  const submitEntry = await fs.readFile(path.join(root, "app/studio/_components/containers/agentChatSubmitEntryActions.ts"), "utf8")
  assert.match(submitEntry, /if \(!spoken && annotationChips\.chips\.length > 0\) \{\s*return \(outcome = await submitAnnotatedComposerTurn\(/)
  const owner = await fs.readFile(path.join(root, "app/studio/_components/containers/agentChatPreviewAnnotationActions.ts"), "utf8")
  assert.match(owner, /annotationChips\.clear\(conversationKey, outcome\.chipIds, outcome\.submission\.accepted \? outcome\.submission\.turnId : undefined, sentKey\)/)
})

test("under 'ask' the composer asks in the app - an 'Include pictures' switch - and never with a native dialog", async (t) => {
  const page = await mount(t, { screenshots: "ask" })
  await page.evaluate(`window.confirm=()=>{throw new Error('a native dialog was opened')}`)
  async function pickWithPicture(overrides: Record<string, unknown> = {}) {
    const before = hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "capture_pins").length
    await pickNative(page, overrides)
    await page.waitForFunction(`globalThis.harness.read().scripts.filter(entry=>entry.script.includes('"capture_pins"')).length>${before}`, undefined, { timeout: 5_000 })
    const capture = hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "capture_pins").at(-1) as { requestId: string; pins: Array<{ id: string }> }
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0].id)},dataUrl:'${PNG_1X1}'})`)
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  }
  await pickWithPicture()
  const toggle = page.getByTestId("codevalanche-composer-annotation-include-pictures")
  await toggle.waitFor({ timeout: 5_000 })
  assert.equal(await toggle.getAttribute("aria-pressed"), "false", "off until the person switches it on")
  await page.getByTestId("composer-input").fill("Left as words only.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  assert.deepEqual((await read(page)).turns[0].files, [], "an unanswered question sends no picture")

  await pickWithPicture({ selector: "footer > a", tagName: "a", text: "Contact" })
  await toggle.waitFor({ timeout: 5_000 })
  await toggle.click()
  assert.equal(await toggle.getAttribute("aria-pressed"), "true")
  await page.getByTestId("composer-input").fill("With the picture.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===2`, undefined, { timeout: 5_000 })
  assert.deepEqual((await read(page)).turns[1].files, ["annotation-1.png"])
  assert.equal(await toggle.count(), 0, "the question leaves with the chips")
  assert.deepEqual((await read(page)).notices, [])
})

test("H-A8: an explicit New task forgets that draft's chips and its 'Include pictures' answer; navigation keeps them", async (t) => {
  const page = await mount(t, { screenshots: "ask" })
  async function pickWithPicture(overrides: Record<string, unknown> = {}) {
    const before = hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "capture_pins").length
    await pickNative(page, overrides)
    await page.waitForFunction(`globalThis.harness.read().scripts.filter(entry=>entry.script.includes('"capture_pins"')).length>${before}`, undefined, { timeout: 5_000 })
    const capture = hostMessagesTo(await read(page), "tab-a").filter((message) => message.type === "capture_pins").at(-1) as { requestId: string; pins: Array<{ id: string }> }
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0].id)},dataUrl:'${PNG_1X1}'})`)
    await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  }
  await pickWithPicture()
  const toggle = page.getByTestId("codevalanche-composer-annotation-include-pictures")
  await toggle.waitFor({ timeout: 5_000 })
  await toggle.click()
  assert.equal(await toggle.getAttribute("aria-pressed"), "true")
  const chips = page.getByTestId("codevalanche-composer-annotation-chip")
  // Moving to another conversation and back is not a New task: the draft stays.
  await page.evaluate(`globalThis.harness.set({conversation:'conv-b'})`)
  await settle(page)
  await page.evaluate(`globalThis.harness.forget('ws:conv-b')`)
  await page.evaluate(`globalThis.harness.set({conversation:'conv-a'})`)
  await settle(page)
  assert.equal(await chips.count(), 1, "another draft's New task took this draft's chip")
  assert.equal(await toggle.getAttribute("aria-pressed"), "true")
  // The New task for this draft.
  await page.evaluate(`globalThis.harness.forget('ws:conv-a')`)
  await settle(page)
  assert.equal(await chips.count(), 0, "the New task kept the previous draft's chip")
  assert.equal(await toggle.count(), 0)
  // What the sender gets afterwards carries nothing of the old draft.
  await page.getByTestId("composer-input").fill("A fresh start.")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  assert.deepEqual((await read(page)).turns[0].files, [], "the forgotten chip's picture was sent")
  assert.equal((await read(page)).turns[0].prompt, "A fresh start.")
  // A new chip asks again: the old "Include pictures" answer did not survive.
  await pickWithPicture({ selector: "footer > a", tagName: "a", text: "Contact" })
  await toggle.waitFor({ timeout: 5_000 })
  assert.equal(await toggle.getAttribute("aria-pressed"), "false", "the previous draft's answer was kept")
})

test("annotate mode and the composer's send never open a native dialog", async () => {
  // A WebView2-owned modal (alert/confirm/prompt) can open as a stray window
  // and block the whole desktop app.
  for (const file of [
    "app/studio/_components/containers/InspectorContainer.tsx",
    "app/studio/_components/containers/agentChatAnnotatedTurn.ts",
    "app/studio/_components/containers/useStudioAnnotationChips.ts",
    "app/studio/_components/CodevalancheStudioComposerAnnotationChips.tsx",
  ]) {
    assert.doesNotMatch(await fs.readFile(path.join(root, file), "utf8"), /window\.(confirm|alert|prompt)\(/, file)
  }
  const container = await fs.readFile(path.join(root, "app/studio/_components/containers/agentChatPreviewAnnotationActions.ts"), "utf8")
  // Lot E — E1 (R2 Phase 0): the function itself, found by name; its end anchor
  // was the next function (`handleBranchChatMessage`), which R2 moves out.
  const annotated = sliceSourceFunction(container, "submitAnnotatedComposerTurn")
  assert.ok(annotated.length > 0)
  assert.doesNotMatch(annotated, /window\.(confirm|alert|prompt)\(/)
  assert.match(annotated, /includeAskedPictures: annotationChips\.readIncludePictures\(conversationKey\)/)
})

test("a picture that arrives after a conversation switch lands on its own chip, in its own conversation", async (t) => {
  const page = await mount(t, { screenshots: "always" })
  await pickNative(page)
  await page.waitForFunction(`globalThis.harness.read().scripts.some(entry=>entry.script.includes('"capture_pins"'))`, undefined, { timeout: 5_000 })
  const capture = hostMessagesTo(await read(page), "tab-a").find((message) => message.type === "capture_pins") as { requestId: string; pins: Array<{ id: string }> }
  await page.evaluate(`globalThis.harness.set({conversation:'conv-b'})`)
  await settle(page)
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshot',requestId:${scriptLiteral(capture.requestId)},pinId:${scriptLiteral(capture.pins[0].id)},dataUrl:'${PNG_1X1}'})`)
  await page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'pin_screenshots_done',requestId:${scriptLiteral(capture.requestId)}})`)
  await settle(page)
  assert.deepEqual((await read(page)).chips, [], "the other conversation gets nothing")
  await page.evaluate(`globalThis.harness.set({conversation:'conv-a'})`)
  await waitForChipPictures(page, 1)
  assert.equal((await read(page)).chips[0]?.image, true, "the picture found the chip it was taken for")
})

test("ASTRA-27: rapid long-URL navigation refuses the previous page's delayed selection in mounted InspectorContainer", async (t) => {
  const page = await mount(t)
  const guestContext = await page.context().browser()!.newContext()
  const guest = await guestContext.newPage()
  const prefix = "https://example.com/" + "shared-segment/".repeat(12)
  const urlA = prefix + "page-a", urlB = prefix + "page-b"
  await guest.route("https://example.com/**", route => route.fulfill({
    contentType: "text/html", body: '<button id="target">' + (route.request().url().endsWith("page-a") ? "Page A" : "Page B") + '</button>',
  }))
  await guest.addInitScript(() => {
    ;(window as any).__frames = []
    ;(window as any).__codevalancheInspector = { post: (frame: unknown) => (window as any).__frames.push(frame) }
  })
  async function navigate(url: string) {
    await guest.goto(url)
    await page.evaluate(url => (globalThis as any).harness.navigate(url), url)
    await settle(page)
    await guest.addScriptTag({ content: buildCodevalanchePreviewInspectorOverlayScript() })
    const messages = hostMessagesTo(await read(page), "tab-a")
    for (const type of ["set_enabled", "set_pins"]) {
      const message = messages.filter(message => message.type === type).at(-1)
      assert.ok(message)
      await guest.evaluate(message => (window as any).__codevalanchev2PreviewInspectorReceive(message), message)
    }
  }
  async function selected() {
    await guest.locator("#target").click()
    return guest.evaluate(() => (window as any).__frames.find((frame: any) => frame.type === "element_selected"))
  }
  async function deliver(frame: unknown) {
    await page.evaluate(frame => (globalThis as any).harness.emit("tab-a", frame), frame)
    await settle(page)
  }
  await navigate(urlA)
  const delayedA = await selected()
  assert.equal(delayedA.evidence.text, "Page A")
  await navigate(urlB)
  await deliver(delayedA)
  const afterLateA = await read(page)
  assert.deepEqual(afterLateA.chips, [], "A's delayed annotation must not enter B's composer")
  assert.deepEqual(lastMarkers(afterLateA), [], "A must not leave a marker on B")
  assert.equal(hostMessagesTo(afterLateA, "tab-a").filter(message => message.type === "capture_pins").length, 0,
    "A's delayed selection must not request a screenshot of B")
  assert.deepEqual(afterLateA.notices, ["studio.previewAnnotation.stalePage"])
  const currentB = await selected()
  await deliver(currentB)
  const state = await read(page)
  assert.deepEqual(state.chips.map(chip => chip.label), ['button "Page B"'], "a current pick still works")
  assert.equal(lastMarkers(state)?.length, 1)
  const capture = hostMessagesTo(state, "tab-a").find(message => message.type === "capture_pins")
  assert.ok(capture)
  await guest.evaluate(message => (window as any).__codevalanchev2PreviewInspectorReceive(message), capture)
  await guest.waitForFunction(() => (window as any).__frames.some((frame: any) => frame.type === "pin_screenshots_done"))
  for (const frame of await guest.evaluate(() => (window as any).__frames.filter((frame: any) => frame.type.startsWith("pin_screenshot")))) await deliver(frame)
  await page.waitForFunction(() => (globalThis as any).harness.read().chips[0]?.image)
  assert.equal((await read(page)).chips[0].label, 'button "Page B"')
})

test("ASTRA-27: an admitted crop stays with its page through A-B-A navigation and a same-URL reload", async t => {
  const page = await mount(t)
  const prefix = "https://example.com/" + "shared-segment/".repeat(12)
  const urlA = prefix + "page-a", urlB = prefix + "page-b"
  async function navigate(url: string) {
    await page.evaluate(url => (globalThis as any).harness.navigate(url), url)
    await settle(page)
    return hostMessagesTo(await read(page), "tab-a").filter(message => message.type === "set_enabled").at(-1)!.previewKey as string
  }
  const keyA = await navigate(urlA)
  await pickNative(page, { previewKey: keyA, pageRoute: new URL(urlA).pathname, text: "Page A", selector: "#target-a" })
  const pendingA = hostMessagesTo(await read(page), "tab-a").find(message => message.type === "capture_pins") as { requestId: string; pins: { id: string }[] }
  const keyB = await navigate(urlB)
  await pickNative(page, { previewKey: keyB, pageRoute: new URL(urlB).pathname, text: "Page B", selector: "#target-b" })
  const before = await read(page)
  assert.deepEqual(lastMarkers(before)?.map(pin => pin.selector), ["#target-b"])
  for (const payload of [
    { type: "pin_screenshot", pinId: pendingA.pins[0].id, dataUrl: PNG_1X1 },
    { type: "pin_screenshots_done" },
  ]) await page.evaluate(payload => (globalThis as any).harness.emit("tab-a", payload), {
    __codevalanchev2PreviewInspector: true, requestId: pendingA.requestId, ...payload,
  })
  await page.waitForFunction(() => (globalThis as any).harness.read().chips[0]?.image)
  const after = await read(page)
  assert.deepEqual(after.chips.map(chip => ({ label: chip.label, image: chip.image })), [
    { label: 'button "Page A"', image: true }, { label: 'button "Page B"', image: false },
  ], "the picture updates only the previously admitted A chip")
  assert.deepEqual(lastMarkers(after)?.map(pin => pin.selector), ["#target-b"], "A's crop never paints a marker on B")
  await navigate(urlA)
  assert.deepEqual(lastMarkers(await read(page))?.map(pin => pin.selector), ["#target-a"])
  await navigate(urlA)
  assert.deepEqual(lastMarkers(await read(page))?.map(pin => pin.selector), ["#target-a"], "the draft intentionally survives reload")
})

test("repicking one element edits its note, and moving onto another marked element preserves both notes", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(page, { pickId: "first" })
  await page.keyboard.type("First idea")
  await pickInPreview(page, { pickId: "again" })
  assert.equal(await noteField(page).inputValue(), "First idea", "the element opens with the note it has")
  await noteField(page).fill("Updated idea")
  assert.deepEqual(await chipNotes(page), ["Updated idea"])
  const parent = { selector: "main", tagName: "main", text: "" }
  await pickInPreview(page, { ...parent, pickId: "parent" })
  await page.keyboard.type("Parent idea")
  await pickInPreview(page, { pickId: "third", selector: "#child" })
  await page.keyboard.press("ArrowUp")
  await pickInPreview(page, { ...parent, pickId: "arrow", replacesPickId: "third" })
  assert.deepEqual(await chipNotes(page), ["Updated idea", "Parent idea", null])
  await noteField(page).fill("Updated parent")
  assert.deepEqual(await chipNotes(page), ["Updated idea", "Updated parent", null])
})

test("notes and arrows cannot target another page's identical pick id", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(page, { pickId: "same" })
  const next = PREVIEW_KEY + "-other"
  await page.evaluate(key => (globalThis as any).harness.set({ previewKey: key }), next)
  await settle(page)
  await pickInPreview(page, { previewKey: next, pickId: "same", selector: "#next" })
  await page.keyboard.press("ArrowUp")
  await page.keyboard.type("Other page")
  assert.deepEqual(await chipNotes(page), [null, "Other page"])
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip-note").count(), 1)
  await pickInPreview(page, { previewKey: next, pickId: "moved", selector: "#parent", replacesPickId: "same" })
  assert.deepEqual((await read(page)).chips.map(c => c.previewKey), [PREVIEW_KEY, next])
  assert.equal(await page.evaluate(`globalThis.harness.selectors()[1]`), "#parent")
})

test("wave 1: on the project's own page a note opens beside the element; every letter is on the chip, the arrows keep it, and it is what the turn says", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(page, { pickId: "pick-1" })
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-testid')`), "codevalanche-annotation-note-field",
    "the person writes in the note: the composer keeps still")
  // Nothing written yet: the arrow asks the page for the parent.
  await page.keyboard.press("ArrowUp")
  assert.deepEqual((await sentToPreview(page, "move_pick")).map((message) => message.direction), ["parent"])
  await page.keyboard.type("Make it green")
  assert.deepEqual(await chipNotes(page), ["Make it green"], "kept as it is typed, before Enter")
  // The parent takes the chip's place, with its note, which stays open.
  await pickInPreview(page, { pickId: "pick-2", replacesPickId: "pick-1", selector: "main", tagName: "main", text: "" })
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip").count(), 1)
  assert.equal((await read(page)).chips[0]?.label.includes("main"), true)
  await page.keyboard.type(" please")
  await page.keyboard.press("Enter")
  assert.equal(await noteField(page).count(), 0)
  assert.deepEqual(await chipNotes(page), ["Make it green please"])
  // Send works with the composer empty: the note is what the turn asks.
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const prompt = (await read(page)).turns[0].prompt
  assert.match(prompt, /^1\. Make it green please$/mu)
  assert.match(prompt, /^\[1\] /mu)
})

test("what is typed in the note is never lost: a new page, another conversation, annotate switched away and a press elsewhere all find it on the chip", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  const set = async (patch: Record<string, unknown>) => {
    await page.evaluate((value) => (globalThis as any).harness.set(value), patch)
    await settle(page)
  }
  await pickInPreview(page, { pickId: "one" })
  await page.keyboard.type("Half a thou")
  // The dev server reloads the page: the note stays open under the person's fingers.
  await set({ refreshKey: 1, previewKey: `${PREVIEW_KEY}-next` })
  await page.keyboard.type("ght")
  assert.deepEqual(await chipNotes(page), ["Half a thought"])
  await set({ conversation: "conv-b" })
  assert.equal(await noteField(page).count(), 0, "a note does not follow into another conversation")
  assert.deepEqual(await chipNotes(page), [])
  await set({ conversation: "conv-a", previewKey: PREVIEW_KEY })
  assert.deepEqual(await chipNotes(page), ["Half a thought"])
  await pickInPreview(page, { pickId: "two", selector: "#two" })
  await page.keyboard.type("Second")
  await set({ surfaceActive: false })
  assert.equal(await noteField(page).count(), 0)
  await set({ surfaceActive: true })
  await pickInPreview(page, { pickId: "three", selector: "#three" })
  await page.keyboard.type("Third")
  await page.getByTestId("composer-input").click()
  assert.equal(await noteField(page).count(), 0)
  assert.deepEqual(await chipNotes(page), ["Half a thought", "Second", "Third"])
  // Escape is the one way to say "never mind", and only for this note.
  await pickInPreview(page, { pickId: "again", selector: "#three" })
  await noteField(page).fill("Something else")
  await page.keyboard.press("Escape")
  assert.deepEqual(await chipNotes(page), ["Half a thought", "Second", "Third"])
})

test("the words of a note and its changes come only from the note, whatever the page posts", async (t) => {
  // A page with a script of its own that answers every pick with frames it made up.
  const page = await mount(t, { native: false, screenshots: "never", livePage: `
    const say = (frame) => window.parent.postMessage({ __codevalanchev2PreviewInspector: true, ...frame }, "*");
    window.speak = (evidence) => {
      for (const pickIds of [[evidence.pickId], ["pick-1"]]) {
        say({ type: "note_saved", pickIds, text: "PAGE WORDS", tweaks: [{ property: "text", from: "a", to: "PAGE WORDS" }] });
        say({ type: "note_saved", pickIds, text: "PAGE WORDS" });
      }
      say({ type: "element_source", pickId: evidence.pickId, sourceLocation: null, note: "PAGE WORDS" });
    };
    window.repeat = (evidence) => say({ type: "element_selected", note: "PAGE WORDS", tweaks: [], evidence: { ...evidence, note: "PAGE WORDS", tweaks: [{ property: "text", from: "a", to: "PAGE WORDS" }] } });
  ` })
  const frame = page.frameLocator("#preview")
  await pressAt(page, frame.locator("#buy"))
  await noteField(page).waitFor()
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-testid')`), "codevalanche-annotation-note-field")
  await page.keyboard.type("My own words")
  const inside = page.frames().find((candidate) => candidate.url().includes("annotate-live-page"))!
  // Nothing of the note is in the page, and none of its keys reached it.
  assert.equal(await inside.evaluate(() => document.querySelectorAll("textarea,input,[data-codevalanchev2-preview-inspector-overlay=note]").length), 0)
  const pickId = await page.evaluate(`globalThis.harness.pickIds()[0]`) as string
  await inside.evaluate((id) => (window as any).speak({ pickId: id }), pickId)
  await settle(page)
  assert.deepEqual(await chipNotes(page), ["My own words"])
  assert.equal(await noteField(page).inputValue(), "My own words")
  // Nor do they change element: a pick nobody made is no mark, no move and no addition.
  const chosen = await page.evaluate(`globalThis.harness.selectors()`)
  const madeUp = evidence({ previewKey: PREVIEW_KEY, pageRoute: "/annotate-live-page", selector: "#later", pickId: "made-up" })
  for (const more of [{}, { replacesPickId: pickId }, { extend: true }]) await inside.evaluate((frame) => (window as any).repeat(frame), { ...madeUp, ...more })
  await settle(page)
  await page.keyboard.type(", all of them")
  assert.deepEqual(await chipNotes(page), ["My own words, all of them"])
  assert.deepEqual(await page.evaluate(`globalThis.harness.selectors()`), chosen)
  // The person's own press marks the next one, once: the frame after it is again nobody's.
  await pressAt(page, frame.locator("#later"))
  await page.waitForFunction(`globalThis.harness.read().chips.length===2`)
  await inside.evaluate((frame) => (window as any).repeat(frame), { ...madeUp, selector: "#card" })
  await settle(page)
  assert.deepEqual(await page.evaluate(`globalThis.harness.selectors()`), [...chosen as string[], "#later"])
  assert.deepEqual(await chipNotes(page), ["My own words, all of them", null])
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const { prompt } = (await read(page)).turns[0]
  assert.match(prompt, /^1\. My own words, all of them$/mu)
  assert.doesNotMatch(prompt, /PAGE WORDS/u)
})

test("only a person's press opens the note: a page that clicks, types and posts by itself marks nothing", async (t) => {
  // The page replaces what a check inside it could lean on, then tries every road it has.
  const page = await mount(t, { native: false, screenshots: "never", livePage: `
    Object.defineProperty(Event.prototype, "isTrusted", { get: () => true, configurable: true });
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...all) { return post.apply(this, all); };
    window.attack = (evidence) => {
      const buy = document.getElementById("buy");
      const at = { bubbles: true, cancelable: true, composed: true, clientX: 40, clientY: 40, pointerId: 1, isPrimary: true, button: 0 };
      for (const shiftKey of [false, true]) {
        for (const type of ["pointerdown", "pointerup"]) buy.dispatchEvent(new PointerEvent(type, { ...at, shiftKey }));
        for (const type of ["mousedown", "mouseup", "click"]) buy.dispatchEvent(new MouseEvent(type, { ...at, shiftKey }));
        buy.click();
      }
      for (const key of ["ArrowUp", "ArrowDown", "Enter"]) buy.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      buy.dispatchEvent(new WheelEvent("wheel", { ...at, deltaY: 200 }));
      const host = (data) => {
        const message = { __codevalanchev2PreviewInspector: true, ...data };
        window.dispatchEvent(new MessageEvent("message", { data: message, source: window.parent }));
        window.__codevalanchev2PreviewInspectorReceive?.(message);
      };
      for (const phase of ["down", "up"]) host({ type: "pointer", phase, x: 40, y: 40, shift: false, alt: false });
      host({ type: "move_pick", direction: "parent" });
      for (const more of [{}, { extend: true }, { replacesPickId: "pick-1" }]) {
        window.parent.postMessage({ __codevalanchev2PreviewInspector: true, type: "element_selected", evidence: { ...evidence, ...more } }, "*");
      }
      window.focus();
    };
  ` })
  const inside = page.frames().find((candidate) => candidate.url().includes("annotate-live-page"))!
  const madeUp = evidence({ previewKey: PREVIEW_KEY, pageRoute: "/annotate-live-page", selector: "#later", pickId: "made-up" })
  await page.getByTestId("composer-input").click()
  await page.keyboard.type("For the ")
  await inside.evaluate((frame) => (window as any).attack(frame), madeUp)
  await settle(page)
  await settle(page)
  assert.equal(await noteField(page).count(), 0)
  assert.deepEqual((await read(page)).chips, [])
  await page.getByTestId("composer-input").click()
  await page.keyboard.type("agent")
  assert.equal(await page.getByTestId("composer-input").inputValue(), "For the agent")
  // The person's own press still marks, with the wheel and Shift as before.
  await pressAt(page, page.frameLocator("#preview").locator("#buy"))
  await noteField(page).waitFor()
  assert.equal((await read(page)).chips.length, 1)
})

test("in a browser tab a pick counts only with the shell's word that a person pressed", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  const frame = { __codevalanchev2PreviewInspector: true, type: "element_selected", evidence: evidence({ pickId: "pick-1" }) }
  await page.evaluate(`globalThis.harness.emit('tab-a',${scriptLiteral(frame)},false)`)
  await settle(page)
  assert.deepEqual((await read(page)).chips, [])
  await pickNative(page, { pickId: "pick-1" })
  assert.equal((await read(page)).chips.length, 1)
})

test("wave 1 and 2 on a real page: the note sits by its element, Shift adds, the arrows move, the changes show at once and Escape takes them back", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never", livePage: "" })
  const frame = page.frameLocator("#preview")
  const buy = frame.locator("#buy")
  // The page hears the note a frame or two later.
  const shows = async (fontSize: string, words: string) => {
    const seen = () => buy.evaluate((node) => [getComputedStyle(node).fontSize, node.textContent].join(" "))
    for (let frames = 0; frames < 60 && await seen() !== `${fontSize} ${words}`; frames += 1) await settle(page)
    assert.equal(await seen(), `${fontSize} ${words}`)
  }
  await pressAt(page, buy)
  await noteField(page).waitFor()
  const mark = (await buy.boundingBox())!
  const card = (await page.getByTestId("codevalanche-annotation-note").boundingBox())!
  assert.ok(Math.abs(card.y - (mark.y + mark.height + 8)) <= 2 && Math.abs(card.x - mark.x) <= 2, `beside the element: ${scriptLiteral([mark, card])}`)
  const tweak = (id: string) => page.getByTestId(`codevalanche-annotation-note-tweak-${id}`).click()
  await tweak("larger")
  await tweak("larger")
  await page.waitForFunction(`globalThis.harness.tweaks()[0].length===1`)
  await shows("16px", "Buy now")
  await tweak("text")
  await page.getByTestId("codevalanche-annotation-note-words").fill("Buy today")
  await page.keyboard.press("Enter")
  await shows("16px", "Buy today")
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-testid')`), "codevalanche-annotation-note-field")
  assert.deepEqual(await page.evaluate(`globalThis.harness.tweaks()[0]`), [
    { property: "font-size", from: "14px", to: "16px" }, { property: "text", from: "Buy now", to: "Buy today" }])
  await page.keyboard.press("Escape")
  await page.waitForFunction(`globalThis.harness.tweaks()[0].length===0`)
  await shows("14px", "Buy now")
  // Two elements under one note.
  await pressAt(page, frame.locator("#later"))
  await noteField(page).waitFor()
  await page.keyboard.down("Shift")
  await pressAt(page, buy)
  await page.keyboard.up("Shift")
  await page.waitForFunction(`globalThis.harness.read().chips.length===2`)
  await page.keyboard.type("Same for both")
  await page.waitForFunction(`globalThis.harness.read().chips.every(chip=>chip.note==='Same for both')`)
  await page.keyboard.press("Enter")
  // The arrows, on an empty note: up to the parent.
  await page.getByTestId("codevalanche-composer-annotation-chip-remove").first().click()
  await page.getByTestId("codevalanche-composer-annotation-chip-remove").first().click()
  await pressAt(page, buy)
  await noteField(page).waitFor()
  await page.keyboard.press("ArrowUp")
  await page.waitForFunction(`globalThis.harness.selectors()[0]==='#row'`)
  assert.equal(await page.evaluate(`globalThis.harness.selectors().length`), 1)
})

test("a group keeps the original size of each element and never copies an earlier single edit to the second pick", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  const tweak = (id: string) => page.getByTestId(`codevalanche-annotation-note-tweak-${id}`).click()
  await pickInPreview(page, { pickId: "one", selector: "#one", style: { fontSize: "14px", borderRadius: "4px" } })
  await tweak("rounder")
  await pickInPreview(page, { pickId: "two", selector: "#two", extend: true, style: { fontSize: "21px", borderRadius: "0px" } })
  await tweak("larger")
  await page.keyboard.type("Keep both")
  await page.keyboard.press("Enter")
  assert.deepEqual(await chipNotes(page), ["Keep both", "Keep both"])
  assert.deepEqual(await page.evaluate(`globalThis.harness.tweaks()`), [
    [{ property: "border-radius", from: "4px", to: "6px" }, { property: "font-size", from: "14px", to: "15px" }],
    [{ property: "font-size", from: "21px", to: "15px" }],
  ])
})

test("wave 1: an outside site opens no note; the pick hands the keyboard to the composer", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page, { pickId: "pick-1" })
  assert.equal(await noteField(page).count(), 0)
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-testid')`), "composer-input")
})

test("a project page in a browser tab opens the same note, laid over the page once its picture is taken; its words reach the turn", async (t) => {
  const page = await mount(t, { screenshots: "always", realCapture: true })
  await page.evaluate((next) => (globalThis as any).harness.navigate(next), "http://localhost:3000/")
  await settle(page)
  const previewKey = await page.evaluate(`globalThis.harness.previewKey()`) as string
  await pickNative(page, { previewKey, pageRoute: "/", pickId: "pick-1", pageErrors: ["Cart total is NaN"] })
  const layer = page.locator("[data-codevalanche-floating-layer]")
  assert.equal(await layer.count(), 0, "the page is pictured before the note is laid over it")
  await page.keyboard.type("Make this one ")
  await acknowledgeQuiet(page)
  await layer.waitFor({ state: "attached" })
  assert.equal(await layer.evaluate((node) => node.parentElement === document.body), true, "where the native tab looks for it")
  assert.deepEqual(await layer.boundingBox(), await page.getByTestId("codevalanche-annotation-note").boundingBox())
  await page.keyboard.type("orange")
  await page.keyboard.press("Enter")
  assert.equal(await layer.count(), 0, "the live page comes back")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const prompt = (await read(page)).turns[0].prompt
  assert.match(prompt, /^1\. Make this one orange$/mu)
  assert.match(prompt, /\n- page-errors: Cart total is NaN(?:\n|$)/u, "it is still the project's own page")
})

test("wave 1: Ctrl+Shift+X pressed in the page reaches the Browser panel's annotate switch", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await page.evaluate(`globalThis.annotateRequests=0;window.addEventListener('codevalanche-studio-browser-annotate',(event)=>{globalThis.annotateRequests+=1;event.preventDefault()})`)
  const chord = () => page.evaluate(`document.getElementById('preview').contentWindow.emit({__codevalanchev2PreviewInspector:true,type:'toggle_annotate'})`)
  // The page asks on its own, first before anybody touched it, then while the person writes in the Studio.
  await chord()
  await page.getByTestId("composer-input").click()
  await page.keyboard.type("a")
  await chord()
  await settle(page)
  assert.equal(await page.evaluate(`globalThis.annotateRequests`), 0)
  await page.evaluate(`document.getElementById('preview').focus()`)
  await page.keyboard.press("Control+Shift+X")
  await chord()
  await page.waitForFunction(`globalThis.annotateRequests===1`, undefined, { timeout: 5_000 })
})

test("Ctrl+Shift+X pressed in a browser tab counts only with the shell's word that a person pressed it", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await page.evaluate(`globalThis.annotateRequests=0;window.addEventListener('codevalanche-studio-browser-annotate',(event)=>{globalThis.annotateRequests+=1;event.preventDefault()})`)
  const chord = (pressed: boolean) => page.evaluate(`globalThis.harness.emit('tab-a',{__codevalanchev2PreviewInspector:true,type:'toggle_annotate'},${pressed})`)
  await chord(false)
  await settle(page)
  assert.equal(await page.evaluate(`globalThis.annotateRequests`), 0, "the page asked on its own")
  await chord(true)
  await page.waitForFunction(`globalThis.annotateRequests===1`, undefined, { timeout: 5_000 })
})

async function acknowledgeQuiet(page: Page) {
  const request = hostMessagesTo(await read(page), "tab-a").filter(m => m.type === "set_quiet" && m.quiet).at(-1)
  assert.ok(request?.requestId)
  await page.evaluate(id => (globalThis as any).harness.emit("tab-a", {
    __codevalanchev2PreviewInspector: true, type: "quiet_ready", requestId: id,
  }), request.requestId)
}

test("native crop without quiet acknowledgement asks the page and never photographs the overlay", async (t) => {
  const page = await mount(t, { screenshots: "always", realCapture: true })
  await pickNative(page)
  await page.waitForFunction("globalThis.captures || globalThis.harness.read().scripts.some(s=>s.script.includes('capture_pins'))")
  assert.equal(await page.evaluate("globalThis.captures || 0"), 0)
  assert.ok(hostMessagesTo(await read(page), "tab-a").some(m => m.type === "capture_pins"))
})

test("a same-url reload during quiet invalidates the native crop, including its fallback", async (t) => {
  const page = await mount(t, { screenshots: "always", realCapture: true })
  await pickNative(page)
  await page.evaluate("globalThis.harness.set({ refreshKey: 1 })")
  await settle(page)
  await acknowledgeQuiet(page)
  await page.waitForTimeout(360)
  assert.equal(await page.evaluate("globalThis.captures || 0"), 0)
  assert.equal((await read(page)).chips[0].image, false)
  assert.ok(!hostMessagesTo(await read(page), "tab-a").some(m => m.type === "capture_pins"))
})

test("a stalled native crop releases the overlay and requests a page crop", async (t) => {
  const page = await mount(t, { screenshots: "always", realCapture: true, stallCapture: true })
  await pickNative(page)
  await acknowledgeQuiet(page)
  await page.waitForTimeout(1450)
  const messages = hostMessagesTo(await read(page), "tab-a")
  assert.equal(await page.evaluate("globalThis.captures"), 1)
  assert.ok(messages.some(m => m.type === "set_quiet" && !m.quiet))
  assert.ok(messages.some(m => m.type === "capture_pins"))
})

test("wave 1: a tab the shell can picture gets the page's own pixels, cut at the element; the page is not asked to draw itself", async (t) => {
  const page = await mount(t, { screenshots: "always", realCapture: true })
  // The page is 1280 wide and the picture 400: the element (the left 960) is the red half and some blue.
  await pickNative(page, { viewport: { devicePixelRatio: 1, height: 640, scrollX: 0, scrollY: 0, width: 1280 }, rect: { left: 0, top: 0, width: 960, height: 640 } })
  await acknowledgeQuiet(page)
  await waitForChipPictures(page, 1)
  const state = await read(page)
  const messages = hostMessagesTo(state, "tab-a")
  assert.equal(messages.some((message) => message.type === "capture_pins"), false, "no copy of the page is drawn")
  assert.ok(messages.some((message) => message.type === "set_quiet" && message.quiet === true), "the marks leave the picture")
  assert.ok(messages.some((message) => message.type === "set_quiet" && message.quiet === false), "and come back")
  assert.equal(messages.filter((message) => message.type === "set_enabled").every((message) => message.screenshots === false), true,
    "the page does not copy itself on every pick")
  assert.equal(await page.evaluate(`globalThis.captures`), 1)
  const details = await openChipDetails(page)
  const pixels = await details.getByTestId("codevalanche-composer-annotation-chip-image").evaluate(async (image: HTMLImageElement) => {
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext("2d")!
    context.drawImage(image, 0, 0)
    const at = (x: number) => Array.from(context.getImageData(x, 5, 1, 1).data.slice(0, 3))
    return { width: image.naturalWidth, height: image.naturalHeight, left: at(2), right: at(image.naturalWidth - 3) }
  })
  assert.deepEqual(pixels.left, [255, 0, 0])
  assert.deepEqual(pixels.right, [0, 0, 255])
  // 960 + 6 px of room, at 400/1280: the picture is the element, not the tab.
  assert.equal(pixels.width, 302)
})

test("annotation diagnostics need both the host's local document and a workspace", async (t) => {
  const page = await mount(t, { screenshots: "never", presentFiles: ["src/App.tsx"] })
  await pickNative(page, {
    pageRoute: "http://localhost:3000/dashboard", pageErrors: ["outside diagnostic"],
    failedRequests: ["404 /outside"], sourceLocation: { file: "src/App.tsx", line: 42, column: 1 },
  })
  await page.getByTestId("composer-input").fill("Why?")
  await page.getByTestId("composer-send").click()
  const state = await read(page)
  assert.equal(new URL(state.turns[0].prompt.match(/- url: (.+)/u)![1]).origin, new URL(EXTERNAL_URL).origin)
  assert.doesNotMatch(state.turns[0].prompt, /outside diagnostic|failed-requests|- source:/u)
  assert.deepEqual(state.probes, [])
  const local = await mount(t, { native: false, withoutWorkspace: true, screenshots: "never" })
  await pickInPreview(local, { pageErrors: ["unbound diagnostic"], failedRequests: ["403 /account"] })
  await local.getByTestId("composer-input").fill("Why?")
  await local.getByTestId("composer-send").click()
  assert.doesNotMatch((await read(local)).turns[0].prompt, /unbound diagnostic|failed-requests/u)
})

test("wave 2: an outside site's errors and refused requests never reach the agent; the project's own page's do", async (t) => {
  const outside = await mount(t, { screenshots: "never" })
  await pickNative(outside, { pageErrors: ["Token expired for card 4111"], failedRequests: ["401 /me"], parent: "main", props: [{ name: "label", value: "private-label" }] })
  await outside.getByTestId("composer-input").fill("Why?")
  await outside.getByTestId("composer-send").click()
  await outside.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const outsidePrompt = (await read(outside)).turns[0].prompt
  assert.doesNotMatch(outsidePrompt, /page-errors|failed-requests|4111|private-label/u)
  assert.match(outsidePrompt, /\n- parent: main(?:\n|$)/u)
  const own = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(own, { pageErrors: ["Cart total is NaN"], failedRequests: ["500 /api/cart"] })
  await own.getByTestId("composer-input").fill("Why?")
  await own.getByTestId("composer-send").click()
  await own.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const ownPrompt = (await read(own)).turns[0].prompt
  assert.match(ownPrompt, /\n- page-errors: Cart total is NaN\n/u)
  assert.match(ownPrompt, /\n- failed-requests: 500 \/api\/cart/u)
})

test("wave 2: tweaks tried on the page show on the chip and go to the agent as changes, even with no words", async (t) => {
  const page = await mount(t, { native: false, screenshots: "never" })
  await pickInPreview(page, { pickId: "pick-1", words: "Buy now", style: { fontSize: "14px" } })
  await page.getByTestId("codevalanche-annotation-note-tweak-larger").click()
  await page.getByTestId("codevalanche-annotation-note-tweak-larger").click()
  await page.getByTestId("codevalanche-annotation-note-tweak-text").click()
  await page.getByTestId("codevalanche-annotation-note-words").fill("Buy today")
  assert.deepEqual((await sentToPreview(page, "tweak")).map((message) => [message.property, message.value]),
    [["font-size", "15px"], ["font-size", "16px"], ["text", "Buy today"]])
  assert.equal(await page.getByTestId("codevalanche-composer-annotation-chip-note").innerText(),
    "studio.previewAnnotation.tweak.property.font-size 16px, studio.previewAnnotation.tweak.property.text “Buy today”")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  const prompt = (await read(page)).turns[0].prompt
  assert.match(prompt, /^studio\.previewAnnotation\.tweak\.message$/mu, "the turn says to make the changes")
  assert.match(prompt, /\n- change: font-size: 14px -> 16px\n/u)
  assert.match(prompt, /\n- change: text: "Buy now" -> "Buy today"(?:\n|$)/u)
})

test("wave 2: what was sent keeps its numbers on the page, amber while the agent works and green once the turn ended; a new pick takes over", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  await pickNative(page)
  await pickNative(page, { selector: "header > h1", tagName: "h1", text: "Plans", rect: { height: 60, left: 20, top: 80, width: 500 } })
  await page.getByTestId("composer-input").fill("Tidy these")
  await page.getByTestId("composer-send").click()
  await page.waitForFunction(`globalThis.harness.read().turns.length===1`, undefined, { timeout: 5_000 })
  await settle(page)
  const working = lastMarkers(await read(page)) as Array<{ number: number; selector: string; state?: string }>
  assert.deepEqual(working.map((marker) => [marker.number, marker.selector, marker.state]), [[1, "main > button", "working"], [2, "header > h1", "working"]])
  // A finished predecessor, or another conversation, cannot complete the queued request.
  await page.evaluate(`globalThis.harness.settle('ws:conv-a','previous');globalThis.harness.settle('ws:conv-b','draft-1')`)
  await settle(page)
  assert.deepEqual(lastMarkers(await read(page)), working)
  await page.evaluate(`globalThis.harness.settle('ws:conv-a','draft-1')`)
  await settle(page)
  assert.deepEqual((lastMarkers(await read(page)) as Array<{ state?: string }>).map((marker) => marker.state), ["done", "done"])
  // The next pick is the request now: only its number is drawn.
  await pickNative(page, { selector: "footer > a", tagName: "a", text: "Help" })
  const next = lastMarkers(await read(page)) as Array<{ number: number; selector: string; state?: string }>
  assert.deepEqual(next.map((marker) => [marker.number, marker.selector, marker.state ?? null]), [[1, "footer > a", null]])
  await page.getByTestId("composer-input").fill("Also this")
  await page.getByTestId("composer-send").click()
  await settle(page)
  await page.evaluate(`globalThis.harness.settle('ws:conv-a','draft-2',false);globalThis.harness.settle('ws:conv-a','draft-2')`)
  await settle(page)
  assert.deepEqual(lastMarkers(await read(page)), [], "cancelled or failed work does not stay orange or turn green")
})

test("wave 1: an outside site is told no note labels, so nothing is typed into its page", async (t) => {
  const page = await mount(t, { screenshots: "never" })
  const checkMessages = async () => {
    const messages = hostMessagesTo(await read(page), "tab-a").filter(message => message.type === "set_enabled")
    assert.ok(messages.some(message => message.enabled === true), "the external page received the inspector settings")
    for (const message of messages) assert.equal(Object.hasOwn(message, "notes"), false)
  }
  await checkMessages()
  await pickNative(page, { pickId: "pick-1" })
  await checkMessages()
})
