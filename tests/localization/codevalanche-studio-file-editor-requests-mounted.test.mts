import { readCodevalancheStudioResourceEffects } from "../helpers/readCodevalancheStudioResourceEffects.mts"
import { buildCodevalancheSecretShapeBrowserModules } from "../_helpers/codevalancheSecretShapeBrowserModules.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { build } from "esbuild"
import { createRequire } from "node:module"
import test from "node:test"
import ts from "typescript"
import { CODEVALANCHE_STUDIO_MESSAGES_EN, localizedTexts } from "../helpers/localizedTexts.mts"
import { chromium, type BrowserContext, type Page } from "@playwright/test"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import { ROUTE_CATALOG_SPECIFIERS, routeCatalogCommonJs } from "../helpers/routeCatalogModule.mts"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"

const root = path.resolve(import.meta.dirname, "../..")
const runtimeRequire = createRequire(import.meta.url)
// The closed browser registry needs the generated reply schemas and their real Zod dependency.
async function browserModule(file: string) {
  const result = await build({
    entryPoints: [path.join(root, file)],
    alias: { zod: runtimeRequire.resolve("zod") },
    platform: "browser", format: "cjs", bundle: true, write: false,
  })
  return result.outputFiles[0]!.text
}
const fileSnapshotReplies = await browserModule("lib/generated/contracts/workspace-routes/file-snapshot-replies.ts")
const editorFileReplies = await browserModule("lib/generated/contracts/workspace-routes/editor-file-replies.ts")
const resourceReplies = await browserModule("app/studio/_components/studioWorkspaceResourceReplies.ts")
const compile = (source: string) => ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText

/** Mount the production file-loading seam, without the unrelated chat/sidebar UI. */
async function compileShellFilesHook() {
  const file = "app/studio/_components/CodevalancheStudioShell.tsx"
  const source = await fs.readFile(path.join(root, file), "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const shell = tree.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "CodevalancheStudioShell",
  )
  assert.ok(shell?.body, "the fixture must mount the real Shell file-resolution statements")
  // The file tree is read once per REQUEST IDENTITY (Lot 3, step 4), so the
  // mounted seam is the revision, the request, the two resolved resources and
  // the identity-guarded effect — not an effect keyed on the payload object.
  const wanted = [
    "[filesRevision, setFilesRevision]",
    "filesRetryAfterFailureRef",
    "[resolvedFiles, setResolvedFiles]",
    "filesRequestRef",
    "filesAgentCopyConversation",
    "filesRequest",
    "[resolvedPanels, setResolvedPanels]",
    "panelsRequest",
    "serverSelected",
    "filesLoading",
  ]
  const statements = shell.body.statements.filter(statement => {
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some(declaration =>
        wanted.includes(declaration.name.getText(tree)),
      )
    }
    if (!ts.isExpressionStatement(statement)) return false
    const text = statement.expression.getText(tree)
    if (!text.startsWith("useEffect(")) return false
    return text.includes("subscribeCodevalancheStudioWorkspaceFilesChanged")
      || text.includes("filesRetryAfterFailureRef")
  })
  assert.equal(statements.length, 13, "update the mounted seam if production file loading moves")
  const { ref, effect } = readCodevalancheStudioResourceEffects("Files")
  return compile(`
    const {useEffect,useMemo,useRef,useState}=require('react');
    const {recoverStudioRead,readStudioJson,StudioReadFailure,isTransientStudioReadFailure}=require('readRecovery');
    const {readStudioFilesSelection}=require('resourceReplies');
    const {buildStudioWorkspaceFilesRequest,buildStudioWorkspacePanelsRequest,projectStudioWorkspaceFilesSelection,shouldFetchStudioWorkspaceFiles,isStudioWorkspaceFilesFailureKey,studioWorkspaceFilesFailureKey}=require('filesRequest');
    // Desktop shells pass no browser panels revision/PC scope (F-05 props).
    const panelsRevision=undefined, panelsScope=undefined;
    const {subscribeCodevalancheStudioWorkspaceFilesChanged}=require('filesEvent');
    const {useCodevalancheStudioAgentCopyConversation}=require('agentCopy');
    exports.useShellFiles=initialSelected=>{
      const setError=message=>{if(typeof message==='function'){globalThis.currentFileError=message(globalThis.currentFileError??null);return}globalThis.currentFileError=typeof message==='string'?{key:message}:message;globalThis.errors.push(message)};
      const createCodevalancheStudioMessage=message=>message, getFetch=()=>fetch;
      ${statements.map(statement => statement.getText(tree)).join("\n")}
      ${ref}
      ${effect}
      return {selected:serverSelected,filesLoading};
    };
  `)
}

async function compileFilesPane() {
  const file = 'app/studio/_components/CodevalancheStudioPaneContent.tsx'
  const source = await fs.readFile(path.join(root, file), 'utf8')
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const component = tree.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'CodevalancheStudioPaneContent')
  const branch = component?.body?.statements.find(node => ts.isIfStatement(node) && node.expression.getText(tree) === 'kind === "files"')
  assert.ok(branch, 'mount the production Files pane branch, including its loading boundary')
  const headerFile = "app/studio/_components/CodevalancheStudioFilesPaneHeader.tsx"
  const headerSource = await fs.readFile(path.join(root, headerFile), "utf8")
  const headerTree = ts.createSourceFile(headerFile, headerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const header = headerTree.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "CodevalancheStudioFilesPaneHeader",
  )
  assert.ok(header, "mount the production shared Files header")
  return compile(`
    const React=require('react');
    const studioT=value=>value,getStudioPanelDescriptor=value=>value;
    const useCodevalancheStudioLocalization=()=>({t:studioT});
    const CodevalancheStudioPaneHeader=({children})=>React.createElement('header',null,children);
    const CodevalancheStudioPaneTitle=({children})=>React.createElement('span',null,children);
    const CodevalancheStudioPaneTabs=()=>null;
    ${header.getText(headerTree)}
    const StudioPanelLoadingState=()=>React.createElement('div',{'data-testid':'files-loading'});
    const ErrorState=()=>React.createElement('div',{'data-testid':'files-error'});
    // The Files branch now sits in the Studio's panel boundary; with no error it only passes its children on.
    const CodevalancheStudioPanelBoundary=({children})=>children;
    const FileEditorContainer=({controller})=>{
      React.useEffect(()=>()=>{globalThis.editorUnmounts++},[]);
      return React.createElement('textarea',{value:controller.state.codeContent,onChange:event=>controller.dispatch({type:'fileEditor/setCodeContent',content:event.target.value})});
    };
    exports.FilesPane=input=>{const {kind,controls}=input;${branch.getText(tree)}return null;};
  `)
}


/** Mount the production conflict actions alongside the fixture editor. */
async function compileConflictControls() {
  const file = "app/studio/_components/CodevalancheStudioCodeWorkspace.tsx"
  const source = await fs.readFile(path.join(root, file), "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const conflictButton = tree.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "ConflictActionButton",
  )
  let conflictBanner: ts.ConditionalExpression | undefined
  function visit(node: ts.Node) {
    if (ts.isConditionalExpression(node) && ts.isParenthesizedExpression(node.whenTrue)) {
      const content = node.whenTrue.expression
      if (ts.isJsxElement(content) && content.openingElement.attributes.properties.some(attribute =>
        ts.isJsxAttribute(attribute) && attribute.name.getText(tree) === "data-testid" &&
        attribute.initializer && ts.isStringLiteral(attribute.initializer) &&
        attribute.initializer.text === "file-editor-conflict-banner"
      )) conflictBanner = node
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(conflictBanner && conflictButton, "mount the production conflict banner and action button")
  return compile(`
    const React=require('react');
    const {translateCodevalancheStudio:studioT}=require('../../../../lib/localization/codevalancheStudioLocalization.ts');
    const Banner=({tone,...props})=>React.createElement('div',{role:'alert',...props});
    const Button=({variant,...props})=>React.createElement('button',props);
    const {PLATFORM_FOCUS_RING_INSET_CLASS,PLATFORM_TRANSITION_COLORS_CLASS}=require('interactionStyles');
    ${conflictButton.getText(tree)}
    exports.ConflictControls=input=>{const selectedPath=input.selectedPath;return ${conflictBanner.getText(tree)};};
  `)
}

/** One browser profile: its pages are windows of the app and share web storage. */
async function openBrowser(t: {after:(callback:()=>Promise<void>)=>void}): Promise<BrowserContext> {
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"],
  })
  t.after(()=>browser.close())
  return browser.newContext({ offline: true, serviceWorkers: "block" })
}

async function mount(t: {after:(callback:()=>Promise<void>)=>void}, options: {lazyFiles?:boolean; filesPane?:boolean; conflictControls?:boolean; window?:BrowserContext; origin?:string} = {}): Promise<Page> {
  const page = await (options.window ?? await openBrowser(t)).newPage()
  // The fake engine can answer although the browser transport is offline.
  await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { get: () => true }))
  const pageErrors: string[] = []
  const unexpectedRequests: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  t.after(async () => {
    assert.deepEqual(pageErrors, [])
    assert.deepEqual(unexpectedRequests, [])
  })
  const origin = options.origin ?? "http://127.0.0.1"
  const fixtureUrl = `${origin}/editor-fixture`
  await page.route("**/*", route => {
    const url = route.request().url()
    if (url === fixtureUrl) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    if (url === `${origin}/favicon.ico`) return route.fulfill({ status: 204 })
    unexpectedRequests.push(url)
    return route.abort("blockedbyclient")
  })
  await page.goto(fixtureUrl)
  const modules: Record<string,string> = {}
  for (const [id,file] of Object.entries({react:"react.development.js","react/jsx-runtime":"react-jsx-runtime.development.js","react-dom":"react-dom.development.js","react-dom/client":"react-dom-client.development.js",scheduler:"scheduler.development.js"})) {
    const packageName=id.startsWith("react-dom")?"react-dom":id.startsWith("react/")?"react":id
    modules[id]=await fs.readFile(path.join(path.dirname(runtimeRequire.resolve(`${packageName}/package.json`)),"cjs",file),"utf8")
  }
  const sourceFiles={
    controller:"app/studio/_components/containers/FileEditorContainer.tsx",
    helpers:"app/studio/_components/CodevalancheStudioCodeWorkspace.helpers.ts",
    studioErrors:"app/studio/_components/codevalancheStudioErrors.ts",
    slice:"app/studio/_state/studioFileEditorSlice.ts",
    discard:"app/studio/_components/containers/useCodevalancheStudioDiscardChangesConfirmation.ts",
    drafts:"app/studio/_components/containers/fileEditorDraftStore.ts",
    "../../../../lib/desktop/codevalanchePageRequestId.ts":"lib/desktop/codevalanchePageRequestId.ts",
    "../../../../lib/codevalanche/recovery/sessionWriterIdentity.ts":"lib/codevalanche/recovery/sessionWriterIdentity.ts",
    editorFailures:"app/studio/_components/containers/fileEditorFailures.ts",
    merge:"app/studio/_state/threeWayTextMerge.ts",
    filesRequest:"app/studio/_components/containers/studioWorkspaceFilesRequest.ts",
    readRecovery:"app/studio/_components/boot/codevalancheStudioReadRecovery.ts",
    filesEvent:"app/studio/_components/codevalancheStudioWorkspaceFilesEvent.ts",
    localizedFailure:"lib/localization/codevalancheLocalizedFailure.ts",
    failureNotice:"lib/agent/codevalancheUserFacingFailure.ts",
    failureRedaction:"lib/agent/codevalancheSecretLikeRedaction.ts",
    agentCopy:"app/studio/_components/codevalancheStudioAgentCopyScope.ts",
    routeRequest:"lib/client-runtime/codevalancheRouteRequest.ts",
    "../../../../lib/generated/contracts/workspace-routes/index.ts":"lib/generated/contracts/workspace-routes/index.ts",
    "../../../codevalanche/workspace/workspacePathPolicyShared.ts":"lib/codevalanche/workspace/workspacePathPolicyShared.ts",
    "../../../../lib/desktop/codevalancheDesktopBootRequestTiming.ts":"lib/desktop/codevalancheDesktopBootRequestTiming.ts",
    "./codevalancheDesktopBootRequestsInFlight.ts":"lib/desktop/codevalancheDesktopBootRequestsInFlight.ts",
  }
  for(const [id,file] of Object.entries(sourceFiles)) modules[id]=compile(await fs.readFile(path.join(root,file),"utf8"))
  modules["./file-snapshot-replies.ts"] = fileSnapshotReplies
  modules.resourceReplies = resourceReplies
  Object.assign(modules, await buildCodevalancheSecretShapeBrowserModules())
  modules.englishStudio = "exports.CODEVALANCHE_STUDIO_MESSAGES_EN=" + JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN) + ";"
  modules["./codevalancheEnglishTexts.ts"] = `exports.CODEVALANCHE_ENGLISH_TEXTS=${scriptLiteral(localizedTexts("en"))};exports.isCodevalancheStudioTextKey=key=>key.startsWith("studio.");`
  modules["../../../../lib/localization/codevalancheStudioLocalization.ts"] = CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB;
  // The workspace helpers' own refusal is a Studio key too (live register #84).
  modules["../../../lib/localization/codevalancheStudioLocalization.ts"] = CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB;
  const aliases={
    "../../../../lib/localization/codevalancheLocalizedFailure.ts":"localizedFailure",
    "./bundles/enStudio.ts":"englishStudio",
    "../../../../lib/agent/codevalancheUserFacingFailure.ts":"failureNotice",
    "./codevalancheSecretLikeRedaction.ts":"failureRedaction",
    "../codevalancheStudioAgentCopyScope.ts":"agentCopy",
    "@/lib/client-runtime/codevalancheRouteRequest":"routeRequest",
    // The file watcher reaches the route helper by a relative path (integration 4c6875f054).
    "../../../../lib/client-runtime/codevalancheRouteRequest.ts":"routeRequest",
    "../../../lib/client-runtime/codevalancheRouteRequest.ts":"routeRequest",
    "@/app/studio/_components/CodevalancheStudioCodeWorkspace.helpers":"helpers",
    "../_components/CodevalancheStudioCodeWorkspace.helpers.ts":"helpers",
    "./codevalancheStudioErrors.ts":"studioErrors",
    "./useCodevalancheStudioDiscardChangesConfirmation":"discard",
    "../boot/codevalancheStudioReadRecovery.ts":"readRecovery",
    "./fileEditorDraftStore":"drafts",
    "./fileEditorFailures":"editorFailures",
    // The handoff guard reads the same draft keys, by its own relative path.
    "./containers/fileEditorDraftStore.ts":"drafts",
    "@/app/studio/_state/threeWayTextMerge":"merge",
    "@/app/studio/_state/studioFileEditorSlice":"slice",
  }
  for(const [id,target] of Object.entries(aliases)) modules[id]=`module.exports=require(${scriptLiteral(target)});`
  // The editor announces a real tree change instead of relying on a render
  // (Lot 3, step 4); the fixture mounts the same announcement channel.
  modules["@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"]=`module.exports=require("filesEvent");`
  modules["@/app/studio/_state/studioReducer"]=`const slice=require('slice');exports.createInitialStudioState=input=>({fileEditor:slice.createInitialStudioFileEditorState(input)});exports.selectStudioFileEditorState=state=>state.fileEditor;exports.studioReducer=slice.reduceStudioFileEditor;`
  modules["@/components/ui/confirm-dialog"]=`exports.ConfirmDialog=()=>null;`
  // The editor's lazy CodeWorkspace loading fallback (Astra 77); next/dynamic
  // is stubbed below, so the fallback never renders in this request fixture.
  modules["@/components/ui/screen-states"]=`exports.LoadingState=()=>null;exports.ErrorState=()=>null;`
  // Astra 96: the controller registers its dirty buffer for the agent handoff
  // guard; mount the real registry so the controller's effect runs unchanged.
  modules["../agentHandoffDirtyEditors"]=compile(await fs.readFile(path.join(root,"app/studio/_components/agentHandoffDirtyEditors.ts"),"utf8"))
  modules["../../../../lib/isRecord.ts"]=compile(await fs.readFile(path.join(root,"lib/isRecord.ts"),"utf8"))
  modules["../../../lib/isRecord.ts"]=modules["../../../../lib/isRecord.ts"]
  modules["../../../../lib/client-runtime/codevalancheResponseBody.ts"]=compile(await fs.readFile(path.join(root,"lib/client-runtime/codevalancheResponseBody.ts"),"utf8"))
  modules["../../../../lib/generated/contracts/workspace-routes/editor-file-replies.ts"]=editorFileReplies
  modules["next/dynamic"]=`module.exports=()=>()=>null;`
  modules["next/navigation"]=`exports.useRouter=()=>globalThis.router;`
  modules["@/app/studio/_components/codevalancheStudioFileRoute"]=`exports.buildCodevalancheStudioFileRoute=({workspaceId,path})=>JSON.stringify({workspaceId,path});`
  modules["./useCodevalancheStudioFileWatcher"]=`exports.useCodevalancheStudioFileWatcher=input=>{globalThis.refreshFile=input.onExternalChange;};`
  modules["./useCodevalancheStudioSearchReplaceController"]=`exports.useCodevalancheStudioSearchReplaceController=()=>({});`
  if (options.lazyFiles) modules.shellFiles=await compileShellFilesHook()
  if (options.filesPane) modules.filesPane=await compileFilesPane()
  if (options.conflictControls) {
    modules.interactionStyles = compile(await fs.readFile(path.join(root, "lib/ui/interaction-styles.ts"), "utf8"))
    modules.conflictControls = await compileConflictControls()
  }
  // P07: the panes build their addresses from the generated route catalog, by any relative path.
  for (const id of ROUTE_CATALOG_SPECIFIERS) modules[id] ??= routeCatalogCommonJs()
  modules.entry=compile(`
    const React=require('react');const {createRoot}=require('react-dom/client');const {useFileEditorController}=require('controller');
    const useShellFiles=${options.lazyFiles ? "require('shellFiles').useShellFiles" : "null"};
    globalThis.requests=[];globalThis.errors=[];globalThis.routerRefreshes=0;globalThis.editorUnmounts=0;
    globalThis.fetch=(url,init)=>new Promise((resolve,reject)=>{requests.push({url,body:init?.body,method:init?.method??'GET',resolve,reject});});
    const files={'ws:A.txt':globalThis.reloadedDisk??'disk A','ws:B.txt':'disk B','ws-other:B.txt':'disk B','ws:C.txt':'created C'};
    const serverSelection=selection=>({workspace:{id:selection.workspaceId},filesRequestUrl:'/api/codevalanche/workspaces/'+selection.workspaceId+'/studio-files?path='+encodeURIComponent(selection.path),selectedPath:null,selectedFileContent:null,selectedFileUnsupported:null,selectedPathRequested:!!selection.path});
    globalThis.router={push:route=>globalThis.navigate(JSON.parse(route)),replace:route=>globalThis.navigate(JSON.parse(route)),refresh:()=>{globalThis.routerRefreshes++;}};
    function App(){
      const [selection,setSelection]=React.useState({workspaceId:'ws',path:'A.txt'});
      const [initialSelected,setInitialSelected]=React.useState(()=>serverSelection(selection));
      const loaded=useShellFiles?useShellFiles(initialSelected):null;
      const selected=loaded?.selected;
      const input={selectedWorkspace:{id:selection.workspaceId},selectedPath:useShellFiles?(selected?.selectedPathRequested?selected.selectedPath:null):selection.path,selectedFileContent:useShellFiles?selected?.selectedFileContent??null:(globalThis.unsupportedFor?.[selection.workspaceId+':'+selection.path]?null:files[selection.workspaceId+':'+selection.path]??null),selectedFileUnsupported:useShellFiles?(selected?.selectedFileUnsupported??null):(globalThis.unsupportedFor?.[selection.workspaceId+':'+selection.path]??null),conversationId:'conversation',setError:message=>{if(message)errors.push(message);}};
      const controller=useFileEditorController(input);
      globalThis.navigate=next=>{setSelection(next);setInitialSelected(serverSelection(next));};
      globalThis.harness={
        read:()=>({selection,state:controller.state,dirty:controller.isDirty,errors,filesLoading:loaded?.filesLoading??false,editorPath:input.selectedPath,routerRefreshes,requests:requests.map(({url,body,method})=>({url,body,method}))}),
        refreshServerProps:()=>setInitialSelected(serverSelection(selection)),
        edit:content=>controller.dispatch({type:'fileEditor/setCodeContent',content}),
        select:path=>{void controller.onSelectPath(path)},
        closeTab:path=>{void controller.onCloseTab(path)},
        confirm:()=>controller.discardConfirmation.onConfirm(),
        save:()=>{void controller.onSaveFile()},
        setCreatePath:path=>controller.dispatch({type:'fileEditor/setNewFilePath',path}),
        create:()=>{void controller.onCreateFile({preventDefault(){}})},
        setOperationTarget:path=>controller.dispatch({type:'fileEditor/setFileOperationTargetPath',path}),
        operate:operation=>{void controller.onRunFileOperation(operation).then(result=>{globalThis.operationResult=result}).catch(error=>{globalThis.operationResult=error.message})},
        refresh:()=>{void globalThis.refreshFile()},
        finish:(index,content,status=200)=>requests[index].resolve(new Response(JSON.stringify(content),{status})),
        reject:index=>requests[index].reject(new TypeError('Network unavailable')),
      };
      return React.createElement('main',{'data-path':selection.path,'data-discard':controller.discardConfirmation.open},${options.filesPane ? "React.createElement(require('filesPane').FilesPane,{kind:'files',filesLoading:loaded.filesLoading,selectedWorkspaceId:selection.workspaceId,selectedPath:input.selectedPath,tree:[],fileEditorController:controller})" : "React.createElement('textarea',{value:controller.state.codeContent,onChange:event=>controller.dispatch({type:'fileEditor/setCodeContent',content:event.target.value})})"}, ${options.conflictControls ? "React.createElement(require('conflictControls').ConflictControls,{selectedPath:input.selectedPath,conflict:controller.state.conflict,onResolveConflict:controller.onResolveConflict})" : "null"});
    }
    const root=createRoot(document.getElementById('root'));
    globalThis.unmountEditor=()=>root.unmount();
    root.render(React.createElement(App));
  `)
  const factories=Object.entries(modules).map(([id,source])=>`${scriptLiteral(id)}:function(module,exports,require,process){\n${source}\n}`).join(",")
  await page.addScriptTag({content:`(()=>{const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;if(!factories[id])throw Error('missing '+id);factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry');})();`})
  try {
    await page.waitForSelector('[data-path="A.txt"]', {state:'attached', timeout:5000})
  } catch (error) {
    if (pageErrors.length) throw new Error("Files pane fixture failed to mount: " + pageErrors.join("; "), { cause: error })
    throw error
  }
  if (options.lazyFiles) {
    await page.waitForFunction(()=>globalThis.harness.read().requests.length===1)
    await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,details:{tree:[],selectedPath:"A.txt",selectedFileContent:"disk A",selectedFileUnsupported:null}}))
    await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="disk A")
  }
  return page
}

test("the production Files pane keeps its mounted editor and focus during a same-resource refresh", async t=>{
  const page=await mount(t,{lazyFiles:true,filesPane:true})
  await page.locator('textarea').fill('unsaved A stays on screen')
  await page.locator('textarea').focus()
  const before=await page.evaluate(()=>globalThis.editorUnmounts)
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('codevalanche:studio-workspace-files-changed')))
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===2)
  assert.equal(await page.getByTestId('codevalanche-pane-files-body').count(),1,'a revalidation with an exact known answer must not unmount the live editor')
  assert.equal(await page.locator('textarea').inputValue(),'unsaved A stays on screen')
  assert.equal(await page.locator('textarea').evaluate(element=>element===document.activeElement),true)
  assert.equal(await page.evaluate(()=>globalThis.editorUnmounts),before)
  await page.evaluate(()=>globalThis.harness.finish(1,{ok:true,details:{tree:[],selectedPath:'A.txt',selectedFileContent:'disk A',selectedFileUnsupported:null}}))
  await page.waitForFunction(()=>!globalThis.harness.read().filesLoading)
  assert.equal(await page.locator('textarea').inputValue(),'unsaved A stays on screen')
  assert.equal(await page.evaluate(()=>globalThis.editorUnmounts),before)
})

test("a different Files resource keeps the old project's editor hidden until its own answer arrives", async t=>{
  const page=await mount(t,{lazyFiles:true,filesPane:true})
  await page.evaluate(()=>globalThis.navigate({workspaceId:'ws-other',path:'B.txt'}))
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===2)
  assert.equal(await page.getByTestId('codevalanche-pane-files-body').count(),0)
  assert.equal(await page.getByTestId('files-loading').count(),1)
  await page.evaluate(()=>globalThis.harness.finish(1,{ok:true,details:{tree:[],selectedPath:'B.txt',selectedFileContent:'disk B',selectedFileUnsupported:null}}))
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==='disk B')
  assert.equal(await page.locator('textarea').inputValue(),'disk B')
})

test("a same-file lazy refresh after Save preserves edits made before the draft debounce", async t=>{
  const page=await mount(t,{lazyFiles:true})
  await page.locator("textarea").fill("saved A")
  await page.evaluate(()=>globalThis.harness.save())
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===2)
  await page.evaluate(()=>globalThis.harness.finish(1,{ok:true,workspace:{id:"ws"},path:"A.txt"}))
  await page.waitForFunction(()=>globalThis.harness.read().routerRefreshes===1&&!globalThis.harness.read().state.isSavingFile)

  // Freeze the 400 ms draft timer: the reported loss happens before any
  // durable draft exists, so a restore must not mask a live-buffer reset.
  const now=new Date("2026-09-09T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.locator("textarea").fill("newer unsaved A after Save")
  await page.clock.runFor(16)
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")),null)
  // A fresh server-rendered selected object has the same requested path but
  // carries null file details until the Shell's replacement GET completes.
  await page.evaluate(()=>globalThis.harness.refreshServerProps())
  await page.clock.runFor(32)
  const pending=await page.evaluate(()=>{
    const view=globalThis.harness.read();
    return {content:view.state.codeContent,baseline:view.state.baselineCodeContent,dirty:view.dirty,path:view.editorPath,loading:view.filesLoading};
  })
  assert.equal((await page.evaluate(()=>globalThis.harness.read())).requests.length,3)
  await page.evaluate(()=>globalThis.harness.finish(2,{ok:true,details:{tree:[],selectedPath:"A.txt",selectedFileContent:"saved A",selectedFileUnsupported:null}}))
  await page.clock.runFor(32)
  const returned=await page.evaluate(()=>{
    const view=globalThis.harness.read();
    return {content:view.state.codeContent,baseline:view.state.baselineCodeContent,dirty:view.dirty,path:view.editorPath,loading:view.filesLoading};
  })
  await page.clock.runFor(400)
  const persisted=await page.evaluate(()=>JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null"))
  assert.deepEqual({pending,returned,persistedContent:persisted?.content??null},{
    pending:{content:"newer unsaved A after Save",baseline:"saved A",dirty:true,path:"A.txt",loading:false},
    returned:{content:"newer unsaved A after Save",baseline:"saved A",dirty:true,path:"A.txt",loading:false},
    persistedContent:"newer unsaved A after Save",
  })
})

const DRAFT_KEY="codevalanche:editor-draft:v1:ws:A.txt"
const type=(page:Page,text:string)=>page.locator("textarea").fill(text)
const saved=(page:Page)=>page.waitForFunction(()=>globalThis.harness.read().state.draftPersistenceStatus==="saved")
const shown=(page:Page)=>page.locator("textarea").inputValue()
/** Every draft kept for the file, sorted by text. */
const kept=(page:Page)=>page.evaluate(key=>{
  const stored=JSON.parse(localStorage.getItem(key)||"null")
  return stored?[stored,...(stored.others??[])].map(draft=>draft.content).sort():[]
},DRAFT_KEY)
const waitForKept=(page:Page,expected:string[])=>page.waitForFunction(({key,expected})=>{
  const stored=JSON.parse(localStorage.getItem(key)||"null")
  return JSON.stringify(stored?[stored,...(stored.others??[])].map(draft=>draft.content).sort():[])===JSON.stringify(expected)
},{key:DRAFT_KEY,expected})

/** Reload the real document, then run the same controller bundle on the fresh DOM. */
async function reloadEditor(page:Page,options:{paused?:boolean;disk?:string;clean?:boolean}={}) {
  const bundle=await page.locator("script").textContent()
  assert.ok(bundle)
  await page.reload()
  if(options.paused) await page.clock.resume()
  if(options.disk) await page.evaluate(disk=>{globalThis.reloadedDisk=disk},options.disk)
  await page.addScriptTag({content:bundle})
  if(options.clean) {
    await page.locator("textarea").waitFor()
    await settled(page)
    assert.equal(await page.evaluate(()=>globalThis.harness.read().dirty),false)
    return
  }
  await page.waitForFunction(()=>globalThis.harness?.read().state.draftRestored,null,{timeout:5000})
}

test("two pages editing one file each restore their own text after browser reload", async t=>{
  const window=await openBrowser(t)
  const first=await mount(t,{window}), second=await mount(t,{window})
  const texts=["first window","second window"] as const
  await type(first,texts[0])
  await saved(first)
  await type(second,texts[1])
  await saved(second)
  assert.deepEqual(await kept(first),texts)
  for(const order of [[first,second],[second,first]]) {
    for(const page of order) await reloadEditor(page)
    assert.deepEqual(await Promise.all([shown(first),shown(second)]),texts)
    await Promise.all([saved(first),saved(second)])
    assert.deepEqual(await kept(first),texts)
    for(const page of order) assert.deepEqual(await page.evaluate(()=>globalThis.harness.read().requests),[])
  }
  await type(first,"disk A")
  await waitForKept(second,["second window"])
  assert.equal(await shown(second),"second window")
  await reloadEditor(first,{clean:true})
  await reloadEditor(second)
  assert.deepEqual(await Promise.all([shown(first),shown(second)]),["disk A","second window"])
  assert.deepEqual(await kept(second),["second window"])
})

test("reloading before the draft timer fires keeps the last edit beside the other page's draft", async t=>{
  const window=await openBrowser(t)
  const first=await mount(t,{window}), second=await mount(t,{window})
  await type(first,"first window")
  await saved(first)
  await type(second,"second window")
  await saved(second)
  const now=new Date("2026-09-26T12:00:00Z")
  await first.clock.install({time:now})
  await first.clock.pauseAt(now)
  await type(first,"first window edited")
  await first.clock.runFor(16)
  assert.deepEqual(await kept(second),["first window","second window"])
  await reloadEditor(first,{paused:true})
  assert.equal(await shown(first),"first window edited")
  assert.equal(await shown(second),"second window")
  assert.deepEqual(await kept(second),["first window edited","second window"])
})

test("an unavailable page hint cannot block a durable edit or a restart restore", async t=>{
  const window=await openBrowser(t)
  await window.addInitScript(()=>Object.defineProperty(globalThis,"sessionStorage",{get(){throw new Error("unavailable")}}))
  const page=await mount(t,{window})
  await type(page,"unsaved edit")
  await saved(page)
  assert.deepEqual(await kept(page),["unsaved edit"])
  await reloadEditor(page)
  assert.equal(await shown(page),"unsaved edit")
  await type(page,"disk A")
  await waitForKept(page,[])
})

test("saving a reloaded page writes its own edit and leaves the other page's draft intact", async t=>{
  const window=await openBrowser(t)
  const first=await mount(t,{window}), second=await mount(t,{window})
  await type(first,"first edit")
  await saved(first)
  await type(second,"second edit")
  await saved(second)
  await reloadEditor(first)
  await saved(first)
  await first.evaluate(()=>globalThis.harness.save())
  await first.waitForFunction(()=>globalThis.harness.read().requests.length===1)
  const [request]=await first.evaluate(()=>globalThis.harness.read().requests)
  assert.equal(request.method,"PUT")
  assert.equal(JSON.parse(request.body).content,"first edit")
  await first.evaluate(()=>globalThis.harness.finish(0,{ok:true,workspace:{id:"ws"},path:"A.txt"}))
  await first.waitForFunction(()=>!globalThis.harness.read().dirty)
  await waitForKept(second,["second edit"])
  assert.equal(await shown(first),"first edit")
  assert.equal(await shown(second),"second edit")
  await second.evaluate(()=>globalThis.harness.refresh())
  await second.waitForFunction(()=>globalThis.harness.read().requests.length===1)
  await second.evaluate(()=>globalThis.harness.finish(0,{ok:true,path:"A.txt",content:"first edit"}))
  await second.waitForFunction(()=>globalThis.harness.read().state.conflict?.theirs==="first edit")
  assert.equal(await shown(second),"second edit")
  assert.deepEqual(await kept(second),["second edit"])
  await reloadEditor(first,{clean:true,disk:"first edit"})
  await reloadEditor(second,{disk:"first edit"})
  assert.deepEqual(await Promise.all([shown(first),shown(second)]),["first edit","second edit"])
  assert.equal(await second.evaluate(()=>globalThis.harness.read().state.conflict?.theirs),"first edit")
})

test("a draft saved in one window survives another window going back to the original text", async t=>{
  const window=await openBrowser(t)
  const first=await mount(t,{window}), second=await mount(t,{window})
  await type(first,"first window")
  await saved(first)
  await type(second,"second window")
  await saved(second)
  await waitForKept(second,["first window","second window"])
  await type(first,"disk A")
  await waitForKept(first,["second window"])
  await second.close({runBeforeUnload:false})
  await first.close()
  const reopened=await mount(t,{window})
  await reopened.waitForFunction(()=>globalThis.harness.read().state.draftRestored)
  assert.equal(await shown(reopened),"second window")
  await type(reopened,"disk A")
  await waitForKept(reopened,[])
})

test("closing or reloading an untouched file leaves the draft of the other window", async t=>{
  for(const action of ["select","close"] as const){
    const window=await openBrowser(t)
    const untouched=await mount(t,{window}), editing=await mount(t,{window})
    await type(editing,"still being written")
    await saved(editing)
    await untouched.evaluate(action=>action==="select"?globalThis.harness.select("A.txt"):globalThis.harness.closeTab("A.txt"),action)
    await settled(untouched)
    assert.deepEqual(await kept(editing),["still being written"],action)
  }
})

test("a window that restored another window's live draft cannot take it away", async t=>{
  const window=await openBrowser(t)
  const writer=await mount(t,{window})
  await type(writer,"writer's text")
  await saved(writer)
  const reader=await mount(t,{window})
  await reader.waitForFunction(()=>globalThis.harness.read().state.draftRestored)
  await type(reader,"reader's text")
  await waitForKept(reader,["reader's text","writer's text"])
  await type(reader,"disk A")
  await waitForKept(reader,["writer's text"])
  assert.equal(await shown(writer),"writer's text")
})

test("a draft restored after a restart is replaced and removed as the editor's own", async t=>{
  const window=await openBrowser(t)
  const before=await mount(t,{window})
  await type(before,"yesterday")
  await saved(before)
  await before.close()
  const after=await mount(t,{window})
  await after.waitForFunction(()=>globalThis.harness.read().state.draftRestored)
  await type(after,"today")
  await waitForKept(after,["today"])
  await type(after,"disk A")
  await waitForKept(after,[])
})

test("a draft the storage refuses to remove is not offered again in the same session", async t=>{
  const page=await mount(t)
  await type(page,"dropped")
  await saved(page)
  await page.evaluate(()=>{Storage.prototype.removeItem=()=>{throw new Error("refused")}})
  await type(page,"disk A")
  await page.evaluate(()=>globalThis.navigate({workspaceId:"ws",path:"B.txt"}))
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="disk B")
  await page.evaluate(()=>globalThis.navigate({workspaceId:"ws",path:"A.txt"}))
  await page.waitForFunction(()=>globalThis.harness.read().selection.path==="A.txt"&&globalThis.harness.read().state.codeContent!=="disk B")
  assert.equal(await shown(page),"disk A")
})

test("the editor opens and keeps its draft on a plain http address, as a phone reaches it", async t=>{
  const page=await mount(t,{origin:"http://phone.test"})
  assert.equal(await page.evaluate(()=>window.isSecureContext),false)
  await type(page,"typed on the phone")
  await saved(page)
  assert.deepEqual(await kept(page),["typed on the phone"])
})

test("rapid edits keep draft writes debounced until the latest 400 ms timer fires", async t=>{
  const page=await mount(t)
  const now=new Date("2026-09-26T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.evaluate(()=>{
    globalThis.draftWrites=0
    const original=Storage.prototype.setItem
    Storage.prototype.setItem=function(key,value){
      if(key==="codevalanche:editor-draft:v1:ws:A.txt")globalThis.draftWrites++
      return original.call(this,key,value)
    }
  })
  await page.locator("textarea").fill("first edit")
  await page.clock.runFor(16)
  await page.locator("textarea").fill("second edit")
  await page.clock.runFor(16)
  assert.deepEqual(await page.evaluate(()=>({writes:globalThis.draftWrites,draft:localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")})),{writes:0,draft:null})
  await page.clock.runFor(400)
  assert.deepEqual(await page.evaluate(()=>({
    writes:globalThis.draftWrites,
    content:JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null")?.content??null,
  })),{writes:1,content:"second edit"})
})

test("unmount flushes the latest dirty edit before its debounce timer fires", async t=>{
  const page=await mount(t)
  const now=new Date("2026-09-26T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.locator("textarea").fill("last edit before close")
  await page.clock.runFor(16)
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")),null)
  await page.evaluate(()=>globalThis.unmountEditor())
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null")?.content??null),"last edit before close")
})

test("file selection change flushes the previous file's pending draft", async t=>{
  const page=await mount(t)
  const now=new Date("2026-09-26T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.locator("textarea").fill("A before route change")
  await page.clock.runFor(16)
  await page.evaluate(()=>globalThis.navigate({workspaceId:"ws",path:"B.txt"}))
  await page.clock.runFor(16)
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null")?.content??null),"A before route change")
})

test("an unsupported file flushes the last dirty editor buffer before its draft timer fires", async t=>{
  const page=await mount(t)
  const now=new Date("2026-09-26T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.locator("textarea").fill("last unsaved edit")
  await page.clock.runFor(16)
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")),null)

  await page.evaluate(()=>{
    globalThis.unsupportedFor={"ws:A.txt":{kind:"binary",sizeBytes:16}}
    globalThis.harness.refreshServerProps()
  })
  await page.clock.runFor(16)
  const actual=await page.evaluate(()=>({
    content:globalThis.harness.read().state.codeContent,
    unsupported:globalThis.harness.read().state.conflict?.kind??null,
    draft:JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null")?.content??null,
  }))
  assert.deepEqual(actual,{content:"last unsaved edit",unsupported:"external_unsupported",draft:"last unsaved edit"})
})

test("a confirmed discard does not restore a draft whose timer was pending", async t=>{
  const page=await mount(t)
  const now=new Date("2026-09-26T12:00:00Z")
  await page.clock.install({time:now})
  await page.clock.pauseAt(now)
  await page.locator("textarea").fill("discard this edit")
  await page.clock.runFor(16)
  await page.evaluate(()=>globalThis.harness.select("B.txt"))
  await page.waitForSelector('[data-discard="true"]')
  await page.evaluate(()=>globalThis.harness.confirm())
  await page.waitForSelector('[data-path="B.txt"]')
  assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")),null)
})

for(const failure of ["http500","rejected"] as const) {
  test(`a ${failure} same-file lazy refresh preserves newer edits and reports the load failure`,async t=>{
    const page=await mount(t,{lazyFiles:true})
    await page.locator("textarea").fill("saved A")
    await page.evaluate(()=>globalThis.harness.save())
    await page.waitForFunction(()=>globalThis.harness.read().requests.length===2)
    await page.evaluate(()=>globalThis.harness.finish(1,{ok:true,workspace:{id:"ws"},path:"A.txt"}))
    await page.waitForFunction(()=>globalThis.harness.read().routerRefreshes===1&&!globalThis.harness.read().state.isSavingFile)
    const now=new Date("2026-09-09T12:00:00Z")
    await page.clock.install({time:now})
    await page.clock.pauseAt(now)
    await page.locator("textarea").fill("newer unsaved A before refresh failure")
    await page.clock.runFor(16)
    assert.equal(await page.evaluate(()=>localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")),null)
    await page.evaluate(()=>globalThis.harness.refreshServerProps())
    await page.clock.runFor(32)
    // The tree is read once per request identity (Lot 3, step 4): the save
    // announced a real file change, so the read waiting here is the one that
    // announcement caused, not one manufactured by re-rendering the same
    // server payload.
    await page.evaluate(failure=>{
      const index=globalThis.requests.length-1;
      if(failure==="rejected")globalThis.harness.reject(index);
      else globalThis.harness.finish(index,{ok:false,error:"File read failed"},500);
    },failure)
    // Exhaust the two bounded read retries before asserting the final failure.
    for (const delay of [300, 800]) {
      await page.clock.runFor(delay)
      await page.evaluate(failure=>{const index=globalThis.requests.length-1;if(failure==="rejected")globalThis.harness.reject(index);else globalThis.harness.finish(index,{ok:false,error:"File read failed"},500)},failure)
    }
    await page.clock.runFor(32)
    const failed=await page.evaluate(()=>{
      const view=globalThis.harness.read();
      return {content:view.state.codeContent,baseline:view.state.baselineCodeContent,dirty:view.dirty,path:view.editorPath,loading:view.filesLoading,errors:view.errors};
    })
    await page.clock.runFor(400)
    const persisted=await page.evaluate(()=>JSON.parse(localStorage.getItem("codevalanche:editor-draft:v1:ws:A.txt")||"null"))
    assert.deepEqual({failed,persistedContent:persisted?.content??null},{
      failed:{content:"newer unsaved A before refresh failure",baseline:"saved A",dirty:true,path:"A.txt",loading:false,errors:["studio.files.loadProjectFilesFailed"]},
      persistedContent:"newer unsaved A before refresh failure",
    })
  })
}

for(const destination of [{workspaceId:"ws",path:"B.txt"},{workspaceId:"ws-other",path:"A.txt"}]) {
  test(`lazy file retention does not carry A's buffer into ${destination.workspaceId}/${destination.path}`,async t=>{
    const page=await mount(t,{lazyFiles:true})
    await page.clock.install()
    await page.locator("textarea").fill("unsaved source A")
    await page.evaluate(destination=>globalThis.navigate(destination),destination)
    await page.waitForFunction(()=>globalThis.harness.read().requests.length===2&&globalThis.harness.read().state.codeContent==="")
    const pending=await page.evaluate(()=>globalThis.harness.read())
    assert.equal(pending.editorPath,null,"an actually different file must not retain the source selection")
    await page.evaluate(()=>globalThis.harness.finish(1,{ok:false,error:"Destination read failed"},500))
    for(const [delay,index] of [[300,2],[800,3]]){await page.clock.runFor(delay);await page.evaluate(index=>globalThis.harness.finish(index,{ok:false,error:"Destination read failed"},500),index)}
    await page.clock.runFor(32)
    await page.waitForFunction(()=>!globalThis.harness.read().filesLoading)
    const failed=await page.evaluate(()=>globalThis.harness.read())
    assert.equal(failed.editorPath,null,"a failed destination load must not restore the source file")
    assert.equal(failed.state.codeContent,"")
    assert.equal(failed.errors.at(-1),"studio.files.loadProjectFilesFailed")
    await page.evaluate(()=>globalThis.harness.refreshServerProps())
    await page.waitForFunction(()=>globalThis.harness.read().requests.length===5)
    await page.evaluate(destination=>globalThis.harness.finish(4,{ok:true,details:{tree:[],selectedPath:destination.path,selectedFileContent:"destination disk",selectedFileUnsupported:null}}),destination)
    await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="destination disk")
    const result=await page.evaluate(()=>globalThis.harness.read())
    assert.equal(result.state.serverWorkspaceId,destination.workspaceId)
    assert.equal(result.state.serverPath,destination.path)
    assert.equal(result.dirty,false)
  })
}

test("confirmed discard opens B's contents instead of relabeling A's dirty buffer", async t=>{
  const page=await mount(t)
  await page.locator("textarea").fill("unsaved A")
  await page.evaluate(()=>globalThis.harness.select("B.txt"))
  await page.waitForSelector('[data-discard="true"]')
  await page.evaluate(()=>globalThis.harness.confirm())
  await page.waitForSelector('[data-path="B.txt"]')
  assert.equal(await page.locator("textarea").inputValue(),"disk B")
  assert.equal((await page.evaluate(()=>globalThis.harness.read())).state.serverPath,"B.txt")
})

test("older file reads cannot replace a newer completed read", async t=>{
  const page=await mount(t)
  await page.evaluate(()=>{globalThis.harness.refresh();globalThis.harness.refresh();})
  await page.evaluate(()=>globalThis.harness.finish(1,{ok:true,path:"A.txt",content:"newer external A"}))
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="newer external A")
  await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,path:"A.txt",content:"older external A"}))
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.equal(await page.locator("textarea").inputValue(),"newer external A")
})

test("a late file read cannot replace another workspace's selected file", async t=>{
  const page=await mount(t)
  await page.evaluate(()=>globalThis.harness.refresh())
  await page.evaluate(()=>globalThis.navigate({workspaceId:"ws-other",path:"B.txt"}))
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="disk B")
  await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,path:"A.txt",content:"old workspace A"}))
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.equal(await page.locator("textarea").inputValue(),"disk B")
  assert.equal((await page.evaluate(()=>globalThis.harness.read())).state.serverWorkspaceId,"ws-other")
})

test("a late save acknowledgement cannot mark another workspace's buffer saved", async t=>{
  const page=await mount(t)
  await page.locator("textarea").fill("saved A")
  await page.evaluate(()=>globalThis.harness.save())
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===1)
  await page.evaluate(()=>globalThis.navigate({workspaceId:"ws-other",path:"B.txt"}))
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="disk B")
  await page.locator("textarea").fill("unsaved B")
  await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,workspace:{id:"ws"},path:"A.txt"}))
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const result=await page.evaluate(()=>globalThis.harness.read())
  assert.equal(result.state.codeContent,"unsaved B")
  assert.equal(result.state.baselineCodeContent,"disk B")
  assert.equal(result.dirty,true)
})

test("creating a file cannot discard edits made after its discard confirmation", async t=>{
  const page=await mount(t)
  await page.locator("textarea").fill("old unsaved A")
  await page.evaluate(()=>globalThis.harness.setCreatePath("C.txt"))
  await page.evaluate(()=>globalThis.harness.create())
  await page.waitForSelector('[data-discard="true"]')
  await page.evaluate(()=>globalThis.harness.confirm())
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===1)
  await page.locator("textarea").fill("newer edits A that were never approved for discard")
  await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,workspace:{id:"ws"},path:"C.txt",content:"created C"}))
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const result=await page.evaluate(()=>globalThis.harness.read())
  assert.equal(result.selection.path,"A.txt","automatic navigation must wait for newer edits")
  assert.equal(result.state.codeContent,"newer edits A that were never approved for discard")
  assert.equal(result.dirty,true)
  assert.ok(result.errors.some(message=>/created/i.test(message)&&/edits/i.test(message)),"explain that creation succeeded and the newer buffer was preserved")
})

test("file action callers receive an acknowledged success before closing their operation dialog", async t=>{
  const page=await mount(t)
  await page.evaluate(()=>globalThis.harness.setOperationTarget("C.txt"))
  await page.waitForFunction(()=>globalThis.harness.read().state.fileOperationTargetPath==="C.txt")
  await page.evaluate(()=>globalThis.harness.operate("duplicate"))
  await page.waitForFunction(()=>globalThis.harness.read().requests.length===1)
  const request=(await page.evaluate(()=>globalThis.harness.read())).requests[0]
  assert.deepEqual(JSON.parse(request.body),{operation:"duplicate",path:"A.txt",targetPath:"C.txt"})
  await page.evaluate(()=>globalThis.harness.finish(0,{ok:true,workspace:{id:"ws"},operation:"duplicate",path:"C.txt",content:"created C"}))
  await page.waitForSelector('[data-path="C.txt"]')
  assert.equal(await page.evaluate(()=>globalThis.operationResult),true)
})

// Astra F2 (audit 25 Sep): a refresh that finds the open file turned binary or
// too large must keep the unsaved text as a typed conflict, never empty it.
test("a same-file refresh that finds the file unsupported keeps the unsaved text as a conflict", async t=>{
  const page=await mount(t)
  await page.locator("textarea").fill("unsaved work in A")
  await page.evaluate(()=>{globalThis.unsupportedFor={"ws:A.txt":{kind:"binary",sizeBytes:4096}};globalThis.harness.refreshServerProps()})
  await page.waitForFunction(()=>globalThis.harness.read().state.conflict!==null||globalThis.harness.read().state.codeContent!=="unsaved work in A")
  const view=await page.evaluate(()=>{const v=globalThis.harness.read();return {content:v.state.codeContent,conflict:v.state.conflict?.kind??null,unsupported:v.state.conflict?.unsupportedKind??null}})
  assert.deepEqual(view,{content:"unsaved work in A",conflict:"external_unsupported",unsupported:"binary"})
})

test("a failed file save explains access and retains the unsaved buffer without exposing the system error", async t => {
  const page = await mount(t)
  await page.locator("textarea").fill("my unsaved changes")
  await page.evaluate(() => globalThis.harness.save())
  await page.waitForFunction(() => globalThis.harness.read().requests.length === 1)
  await page.evaluate(() => globalThis.harness.finish(0, { ok: false, code: "EACCES", error: "EACCES: permission denied, open C:\\private\\A.txt API_KEY=sk-diagnostic-fixture-123456" }, 403))
  await page.waitForFunction(() => globalThis.harness.read().errors.length > 0)
  const result = await page.evaluate(() => globalThis.harness.read())
  assert.equal(result.state.codeContent, "my unsaved changes")
  assert.equal(result.dirty, true)
  const failure = result.errors.at(-1)
  assert.equal(typeof failure, "object", "keep the technical cause in the closed diagnostic disclosure")
  assert.doesNotMatch(failure.sentence, /EACCES|C:\\private/u)
  // Astra 76's guarded wording: who can fix it, then what happened.
  assert.match(failure.sentence, /^Ask the project owner to check your file permissions\. Access was denied\./u)
  assert.match(failure.detail, /EACCES/u)
  assert.doesNotMatch(failure.detail, /sk-diagnostic-fixture-123456/u)
})

test("a failed file refresh names the next step and keeps its technical reason without dropping unsaved text", async t => {
  const page = await mount(t)
  await page.locator("textarea").fill("unsaved text stays here")
  await page.evaluate(() => globalThis.harness.refresh())
  await page.waitForFunction(() => globalThis.harness.read().requests.length === 1)
  await page.evaluate(() => globalThis.harness.finish(0, { ok: false, error: "internal_file_read_failed", code: "unrecognized_read_failure" }, 500))
  await page.waitForFunction(() => globalThis.harness.read().errors.length > 0)
  const result = await page.evaluate(() => globalThis.harness.read())
  assert.equal(result.state.codeContent, "unsaved text stays here")
  const failure = result.errors.at(-1)
  assert.equal(typeof failure, "object")
  assert.match(failure.sentence, /file could not be opened.*try again/iu)
  assert.doesNotMatch(failure.sentence, /internal_file_read_failed|unrecognized_read_failure/u)
  assert.match(failure.detail, /internal_file_read_failed/u)
})

// Opening a binary file with no unsaved text still shows an empty, clean buffer.
test("opening an unsupported file with no unsaved text resets the buffer", async t=>{
  const page=await mount(t)
  await page.evaluate(()=>{globalThis.unsupportedFor={"ws:A.txt":{kind:"too_large",sizeBytes:99999999}};globalThis.harness.refreshServerProps()})
  await page.waitForFunction(()=>globalThis.harness.read().state.codeContent==="")
  const view=await page.evaluate(()=>{const v=globalThis.harness.read();return {content:v.state.codeContent,conflict:v.state.conflict?.kind??null,dirty:v.dirty}})
  assert.deepEqual(view,{content:"",conflict:null,dirty:false})
})

test("Save Copy emits one guarded PUT for two clicks and allows an explicit retry after refusal", async t => {
  const page = await mount(t, { conflictControls: true })
  await page.locator("textarea").fill("unsaved conflict text")
  await page.evaluate(() => globalThis.harness.refresh())
  await page.waitForFunction(() => globalThis.harness.read().requests.length === 1)
  await page.evaluate(() => globalThis.harness.finish(0, { ok: true, path: "A.txt", content: "external edit" }))

  const copy = page.getByTestId("file-editor-conflict-save-copy")
  await copy.dblclick()
  await page.waitForFunction(() => globalThis.harness.read().state.isRunningFileOperation)
  const before = await page.evaluate(() => globalThis.harness.read())
  const expectedRoute = "/api/codevalanche/workspaces/ws/files"
  assert.deepEqual(before.requests.map(({ url, method }) => [url, method]), [
    [expectedRoute + "?path=A.txt", "GET"],
    [expectedRoute, "PUT"],
  ])
  const copyBody = JSON.parse(before.requests[1].body)
  assert.deepEqual(copyBody, { path: copyBody.path, content: "unsaved conflict text", expectedPreviousContentSha256: "absent" })
  assert.match(copyBody.path, /^A\.conflict-\d{8}-\d{6}\.txt$/u)

  await page.evaluate(() => globalThis.harness.finish(1, { ok: false, code: "EEXIST", error: "Synthetic refusal" }, 409))
  await page.waitForFunction(() => !globalThis.harness.read().state.isRunningFileOperation && globalThis.harness.read().errors.length === 1)
  assert.equal(await page.getByTestId("file-editor-conflict-banner").isVisible(), true)
  assert.equal(await page.locator("textarea").inputValue(), "unsaved conflict text")
  const after = await page.evaluate(() => globalThis.harness.read())
  assert.equal(after.selection.path, "A.txt")
  assert.equal(after.state.conflict?.kind, "external_edit")
  assert.match(after.errors[0].sentence, /CV-FILE-002-EXISTS/u)
  assert.equal(after.requests.length, 2)

  await copy.click()
  await page.waitForFunction(() => globalThis.harness.read().requests.length === 3)
  const retry = (await page.evaluate(() => globalThis.harness.read().requests))[2]
  assert.deepEqual([retry.url, retry.method], [expectedRoute, "PUT"])
  const retryBody = JSON.parse(retry.body)
  assert.deepEqual(retryBody, { path: retryBody.path, content: copyBody.content, expectedPreviousContentSha256: "absent" })
  assert.match(retryBody.path, /^A\.conflict-\d{8}-\d{6}\.txt$/u)
  await page.evaluate(path => globalThis.harness.finish(2, { ok: true, workspace: { id: "ws" }, path }), retryBody.path)
  await page.waitForFunction(expected => globalThis.harness.read().selection.path === expected, retryBody.path)
  assert.equal(await page.getByTestId("file-editor-conflict-banner").count(), 0)
  assert.equal((await page.evaluate(() => globalThis.harness.read().requests)).length, 3)
})

test("a window coming back to a file gets its own unsaved text, not the other window's", async t=>{
  const window=await openBrowser(t)
  const first=await mount(t,{window}), second=await mount(t,{window})
  await first.clock.install()
  await type(first,"first window")
  await saved(first)
  await type(second,"second window")
  await saved(second)
  await waitForKept(second,["first window","second window"])
  await first.evaluate(()=>globalThis.navigate({workspaceId:"ws-other",path:"B.txt"}))
  await first.waitForFunction(()=>globalThis.harness.read().state.codeContent==="disk B")
  assert.deepEqual(await kept(first),["first window","second window"])
  await first.evaluate(()=>globalThis.navigate({workspaceId:"ws",path:"A.txt"}))
  await first.waitForFunction(()=>globalThis.harness.read().state.draftRestored)
  await first.clock.runFor(700)
  assert.deepEqual(await kept(first),["first window","second window"])
  assert.equal(await shown(first),"first window")
})

test("a discarded draft stays gone after a fresh document when storage refuses removeItem", async t=>{
  const page=await mount(t)
  await type(page,"dropped")
  await saved(page)
  await page.evaluate(()=>{ Storage.prototype.removeItem=()=>{throw new Error("refused")} })
  await type(page,"disk A")
  await settled(page)
  await reloadEditor(page,{clean:true})
  assert.equal(await shown(page),"disk A")
  assert.deepEqual(await kept(page),[])
})

test("discard stays pending when storage refuses both removal and replacement", async t=>{
  const page=await mount(t)
  await type(page,"keep until the discard is durable")
  await saved(page)
  await page.evaluate(()=>{
    Storage.prototype.removeItem=Storage.prototype.setItem=()=>{throw new Error("refused")}
    globalThis.harness.select("B.txt")
  })
  await page.waitForSelector('[data-discard="true"]')
  await page.evaluate(()=>globalThis.harness.confirm())
  await settled(page)
  const view=await page.evaluate(()=>globalThis.harness.read())
  assert.equal(view.selection.path,"A.txt")
  assert.equal(view.state.draftPersistenceStatus,"failed")
  assert.equal(view.dirty,true)
  assert.deepEqual(await kept(page),["keep until the discard is durable"])
  assert.equal(view.requests.length,0)
})

test("a duplicate page inheriting session storage leaves the live source draft durable even while its writer is suspended", async t=>{
  const context=await openBrowser(t)
  const writer=await mount(t,{window:context})
  await type(writer,"owned by original")
  await saved(writer)
  const original=await writer.evaluate(key=>JSON.parse(localStorage.getItem(key)!).editor,DRAFT_KEY)
  // Suspend replies from the writer. A duplicate cannot rely on its owner rewriting a lost draft.
  await writer.evaluate(()=>window.addEventListener("storage",e=>e.stopImmediatePropagation(),true))
  const opened=context.waitForEvent("page")
  await writer.evaluate(()=>{window.open("about:blank","_blank")})
  const copy=await opened
  const bundle=await writer.locator("script").textContent()
  assert.ok(bundle)
  await copy.evaluate(()=>{document.body.innerHTML='<div id="root"></div>'})
  assert.equal(await copy.evaluate(key=>sessionStorage.getItem("codevalanche:editor-hint:"+key),DRAFT_KEY),original)
  await copy.evaluate(key=>{
    const set=Storage.prototype.setItem
    ;(window as any).historyOfDrafts=[]
    Storage.prototype.setItem=function(name,value){
      if(this===localStorage&&name===key) (window as any).historyOfDrafts.push(value)
      return set.call(this,name,value)
    }
  },DRAFT_KEY)
  await copy.addScriptTag({content:bundle})
  await copy.waitForFunction(()=>globalThis.harness?.read().state.draftRestored,null,{timeout:5000})
  assert.equal(await shown(copy),"owned by original")
  await type(copy,"edit in duplicate")
  await saved(copy)
  const writes:string[]=await copy.evaluate(()=>(window as any).historyOfDrafts)
  assert.ok(writes.length>0)
  for(const write of writes){
    const row=JSON.parse(write)
    assert.ok([row,...(row.others??[])].some(item=>item.editor===original&&item.content==="owned by original"),"each write preserves the owner's draft")
  }
  assert.deepEqual(await kept(copy),["edit in duplicate","owned by original"])
  await type(copy,"disk A")
  await settled(copy)
  assert.deepEqual(await kept(copy),["owned by original"])
  assert.equal(await shown(writer),"owned by original")
  await writer.close({runBeforeUnload:false})
  const after=await mount(t,{window:context})
  await after.waitForFunction(()=>globalThis.harness?.read().state.draftRestored,null,{timeout:5000})
  assert.equal(await shown(after),"owned by original")
})

test("a page whose own draft has gone does not silently load another editor's draft", async t=>{
  const context=await openBrowser(t)
  const first=await mount(t,{window:context}), second=await mount(t,{window:context})
  await type(first,"first")
  await saved(first)
  await type(second,"second")
  await saved(second)
  await first.evaluate(key=>{
    const row=JSON.parse(localStorage.getItem(key)!)
    delete row.others
    localStorage.setItem(key,JSON.stringify(row))
  },DRAFT_KEY)
  await reloadEditor(first,{clean:true})
  assert.equal(await shown(first),"disk A")
  assert.deepEqual(await kept(first),["second"])
})
