import assert from "node:assert/strict"
import fs from "node:fs/promises"
import ts from "typescript"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "./codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB } from "./codevalancheStudioPanesFixture.mts"

/** The Shell's own file-tree statements, lifted out of its component so a test runs them as they are. */
export async function codevalancheStudioShellFilesSeam() {
  const file = "app/studio/_components/CodevalancheStudioShell.tsx"
  const tree = ts.createSourceFile(file, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const shell = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "CodevalancheStudioShell")
  assert.ok(shell?.body)
  const wanted = [
    "[filesRevision, setFilesRevision]", "filesRetryAfterFailureRef", "[resolvedFiles, setResolvedFiles]",
    "filesRequestRef", "filesRequest", "[resolvedPanels, setResolvedPanels]",
    "panelsRequest", "serverSelected", "filesLoading",
  ]
  const selected = shell.body.statements.filter(node => ts.isVariableStatement(node)
    ? node.declarationList.declarations.some(declaration => wanted.includes(declaration.name.getText(tree)))
    : ts.isExpressionStatement(node) && node.expression.getText(tree).startsWith("useEffect(")
      && /subscribeCodevalancheStudioWorkspaceFilesChanged|filesRetryAfterFailureRef/u.test(node.expression.getText(tree)))
  assert.equal(selected.length, 12)

  return ts.transpileModule(`
    const {useEffect,useMemo,useRef,useState}=require('react');
    const {buildStudioWorkspaceFilesRequest,buildStudioWorkspacePanelsRequest,projectStudioWorkspaceFilesSelection}
      = require('@/app/studio/_components/containers/studioWorkspaceFilesRequest');
    const {subscribeCodevalancheStudioWorkspaceFilesChanged}=require('@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent');
    const {useStudioWorkspaceFilesRead}=require('@/app/studio/_components/useStudioWorkspaceResourceReads');
    const panelsRevision=undefined,panelsScope=undefined;
    const recordError=message=>{
      if(typeof message==='function'){window.currentFileError=message(window.currentFileError??null);return}
      window.currentFileError=message;
      window.fileErrors.push(message);
    };
    exports.useShellFiles=(initialSelected,setError=recordError,filesAgentCopyConversation=null)=>{
      ${selected.map(node => node.getText(tree)).join("\n")}
      useStudioWorkspaceFilesRead({
        filesRequest,resolvedFiles,filesRetryAfterFailureRef,setResolvedFiles,setError,getFetch:()=>fetch
      });
      return {selected:serverSelected,filesLoading};
    };
  `, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
}

/**
 * THE FILES PANE AS THE SHELL WIRES IT: the Shell's own reads, the real editor
 * controller, pane content and file workspace, over a small disk in the page.
 * Only the code editor (a textarea) and the file watcher are stand-ins.
 *
 * `window.disk[project]` is path -> text. While `window.holdReads` is true a
 * file-tree read waits in `window.heldReads`; `window.openProject(id, copy?)`
 * moves to another project, or to a conversation with its own agent copy. With
 * `window.countRowReads` set, `window.rowReads` counts how often a row is read.
 */
export async function buildCodevalancheStudioFilesPaneFixture(options: { files?: number; realEditor?: boolean } = {}) {
  return buildCodevalancheChromiumBundle({
    entry: `
      import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
      import {useShellFiles} from 'shell-files-seam';
      import {useFileEditorController} from '@/app/studio/_components/containers/FileEditorContainer';
      import {CodevalancheStudioPaneContent} from '@/app/studio/_components/CodevalancheStudioPaneContent';
      import {TooltipProvider} from '@/components/ui/tooltip';
      const style=document.createElement('style');style.textContent='[data-codevalanche-pane-scroll=file-tree]{height:200px;overflow:auto}[data-codevalanche-pane-scroll=file-tree] button{display:block}';document.head.append(style);
      const many=(prefix,count)=>Object.fromEntries(Array.from({length:count},(_,i)=>[prefix+String(i).padStart(5,'0')+'.ts','export const value = '+i]));
      window.disk={alpha:{'a.ts':'text of a','b.ts':'text of b','logs/inside.log':'a log',...many('file-',${options.files ?? 60})},beta:{'only-beta.ts':'beta text'}};
      window.fileErrors=[];window.requests=[];window.holdReads=false;window.heldReads=[];
      const unquote=value=>decodeURIComponent(value);
      window.fetch=async(url,init)=>{
        const u=new URL(url,location.origin),project=u.pathname.split('/')[4],disk=window.disk[project]??{},body=init?.body?JSON.parse(init.body):null;
        window.requests.push({path:u.pathname+u.search,method:init?.method??'GET',body});
        if(u.pathname.endsWith('/studio-files')){
          const folder=u.searchParams.get('folder');
          if(folder)return Response.json({ok:true,folder:{entries:Object.keys(disk).filter(p=>p.startsWith(folder+'/')).map(p=>({path:p,name:p.split('/').pop(),kind:'file',size:3,ignored:true})),truncated:false}});
          if(window.holdReads)await new Promise((resolve,reject)=>{window.heldReads.push(resolve);init?.signal?.addEventListener('abort',()=>reject(init.signal.reason))});
          if(window.failReads)return Response.json({ok:false,error:'refused'},{status:400});
          const path=u.searchParams.get('path'),copy=u.searchParams.get('agentConversationId');
          const tree=[{path:'logs',name:'logs',kind:'directory',ignored:true},...Object.keys(disk).filter(p=>!p.includes('/')).map(p=>({path:p,name:p,kind:'file',size:disk[p].length}))];
          if(copy)tree.push({path:'only-in-'+copy+'.ts',name:'only-in-'+copy+'.ts',kind:'file',size:1});
          if(window.countRowReads)for(const row of tree){const size=row.size;Object.defineProperty(row,'size',{enumerable:true,get(){window.rowReads=(window.rowReads??0)+1;return size}})}
          const answer=body=>({ok:true,status:200,json:async()=>body});
          return answer({ok:true,details:{tree,treeTruncated:false,selectedPath:path,selectedFileContent:path?disk[path]??null:null,selectedFileUnsupported:null,latestReviewCompare:null,latestReviewRunId:null,intakeReport:null}});
        }
        if(u.pathname.endsWith('/file-operations')||body?.operation){if(body.operation==='delete')delete disk[body.path];return Response.json({ok:true,workspace:{id:project},operation:body.operation,path:body.targetPath??body.path,content:body.operation==='delete'?null:disk[body.path]??null})}
        if(u.pathname.endsWith('/search-replace')){const q=u.searchParams.get('query');return Response.json({ok:true,workspaceId:project,report:{workspaceId:project,query:q,caseSensitive:false,wholeWord:false,includePatterns:[],excludePatterns:[],
          files:[{path:'b.ts',contentSha256:'0'.repeat(64),sizeBytes:9,matchCount:1,truncated:false,matches:[{matchId:'b.ts:0',lineNumber:1,columnNumber:1,startOffset:0,endOffset:4,byteStart:0,byteEnd:4,matchText:'text',linePreview:'text of b',previewMatchStart:0,previewMatchEnd:4}]}],
          fileCount:1,matchCount:1,scannedFileCount:2,truncated:false,truncationReason:null,skippedFiles:[],generatedAt:'2026-10-29T00:00:00.000Z'}})}
        if(init?.method==='POST'){disk[body.path]='new file';return Response.json({ok:true,workspace:{id:project},path:body.path,content:disk[body.path]})}
        if(init?.method==='PUT'){disk[body.path]=body.content;return Response.json({ok:true,workspace:{id:project},path:body.path,content:body.content})}
        return Response.json({ok:true,path:u.searchParams.get('path'),content:disk[u.searchParams.get('path')]??null});
      };
      const payload=(project,path)=>({workspace:{id:project,name:project,rootDir:'/'+project},filesRequestUrl:'/api/codevalanche/workspaces/'+project+'/studio-files'+(path?'?path='+encodeURIComponent(path):''),
        tree:[],treeTruncated:false,selectedPath:null,selectedPathRequested:Boolean(path),selectedFileContent:null,selectedFileUnsupported:null});
      function Pane({initialSelected,copy}){
        const {selected,filesLoading}=useShellFiles(initialSelected,undefined,copy);
        const path=selected.selectedPathRequested?selected.selectedPath:null;
        const controller=useFileEditorController({selectedWorkspace:selected.workspace,conversationId:'chat',selectedPath:path,selectedFileContent:selected.selectedFileContent,selectedFileUnsupported:selected.selectedFileUnsupported,setError:message=>{if(message)window.fileErrors.push(message)}});
        return <CodevalancheStudioPaneContent kind='files' name='Files' filesLoading={filesLoading} onRetryFiles={()=>{}} fileEditorController={controller}
          selectedWorkspaceId={selected.workspace.id} workspaceName={selected.workspace.name} workspaceRoot={selected.workspace.rootDir} tree={selected.tree||[]} treeTruncated={selected.treeTruncated} selectedPath={path}/>
      }
      function App(){
        const [route,setRoute]=useState({project:'alpha',copy:null,selected:payload('alpha',null)});
        window.goTo=href=>{const params=new URL(href,location.origin).searchParams;setRoute(r=>({...r,project:params.get('workspaceId'),selected:payload(params.get('workspaceId'),params.get('path'))}))};
        window.openProject=(project,copy=null)=>flushSync(()=>setRoute({project,copy,selected:payload(project,null)}));
        return <TooltipProvider><Pane initialSelected={route.selected} copy={route.copy}/></TooltipProvider>
      }
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
    stubsBySpec: {
      "shell-files-seam": await codevalancheStudioShellFilesSeam(),
      "next/dynamic": CODEVALANCHE_STUDIO_PANES_DYNAMIC_STUB,
      "next/navigation": `const router={push:href=>window.goTo(href),replace:href=>window.goTo(href),refresh:()=>{}};exports.useRouter=()=>router;`,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioGitChangesPanel": "exports.CodevalancheStudioGitChangesPanel=()=>null;",
      "app/studio/_components/CodevalancheStudioArtifactsPane": "exports.CodevalancheStudioArtifactsPane=()=>null;",
      "app/studio/_components/containers/useCodevalancheStudioFileWatcher": "exports.useCodevalancheStudioFileWatcher=()=>{};",
      ...(options.realEditor ? {} : { "app/studio/_components/CodevalancheStudioCodeEditor": `const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('textarea',{'aria-label':props.ariaLabel,value:props.value,onChange:event=>props.onChange(event.target.value)});` }),
    },
  })
}
