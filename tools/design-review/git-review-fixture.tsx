import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ChangedFilesCard} from '@/app/studio/_components/CodevalancheStudioChangedFilesCard';
import {CodevalancheStudioGitChangesPanel} from '@/app/studio/_components/CodevalancheStudioGitChangesPanel';
import {CodevalancheStudioGitBranchPicker} from '@/app/studio/_components/CodevalancheStudioGitBranchPicker';
import {CodevalancheStudioActivityGitSection} from '@/app/studio/_components/CodevalancheStudioActivityGitSection';
import {CodevalancheWorkspaceFileDiffSchema} from '@/lib/codevalanche/workspace/schemas/history';
import {buildAiReviewDecisionKey,buildAiReviewHunkDecisionKey} from '@/app/studio/_components/containers/agentChatAiReviewDecisions';
import {buildCodevalancheDiffWhitespaceControl,resolveCodevalancheDiffIgnoreWhitespace} from '@/lib/desktop/git/codevalancheDesktopDiffWhitespace';
import type {CodevalancheGitBranchReadModel} from '@/lib/codevalanche/workspace/git/gitStatusWorktrees';
import type {CodevalancheStudioGitChangesSnapshot} from '@/app/studio/_components/codevalancheStudioGitChangesModel';
import type {CodevalancheStudioActivityGitRepositoryState} from '@/app/studio/_components/codevalancheStudioActivityGitModel';
import type {CodevalancheWorkspaceCompareResult} from '@/lib/codevalanche/workspace/workspaceSchemas';

type Scenario='overview'|'diff'|'hunks'|'branches'|'blocked'|'clean'|'unavailable'|'long'|'rtl'|'activity'|'activity-empty'|'activity-default';
type ReviewWindow=Window&{REVIEW_VERSION?:string;REVIEW_CANDIDATE_ID?:string};
const reviewWindow=window as ReviewWindow,scenarios=new Set<Scenario>(['overview','diff','hunks','branches','blocked','clean','unavailable','long','rtl','activity','activity-empty','activity-default']);
const workspaceId='review-git-workspace',runId='review-git-run',messageId='review-git-message',sha='b'.repeat(64);
const filePath='components/ui/button.tsx';
const initialReceipt='Date locale pentru review. Nicio comandă Git, scriere pe disc, commit sau apply executat.';
const descriptions:Record<Scenario,string>={
  overview:'Cardul real de fișiere schimbate și workbench-ul Git real. Datele sunt locale; toate acțiunile Git care ar modifica repository-ul sunt refuzate explicit.',
  diff:'Deschide un fișier în Changes. Patch-ul și hunk-urile primite sunt locale; rendererul și controalele sunt cele reale.',
  hunks:'Card de review real cu două hunk-uri valide. Keep/Revert actualizează doar ledger-ul local de exemplu; apply rămâne blocat deoarece nu există snapshot aplicabil.',
  branches:'Branch picker real. Selecția raportează ref-ul exact și nu face checkout.',
  blocked:'Branch-ul HEAD și branch-ul ocupat de alt worktree rămân disabled. Motivul nativ, state-ul și callback-ul vin din modelul real.',
  clean:'Snapshot Git local fără modificări. Acțiunile care necesită fișiere selectate sau staged rămân disabled.',
  unavailable:'API-ul local refuză citirea. Produsul real afișează indisponibilitatea; nu primește un succes sau un repository curat inventat.',
  long:'Căi, ref-uri și un patch lung. Windowing-ul și copy contract-ul rămân reale și neschimbate.',
  rtl:'Document RTL explicit cu aceeași geometrie, aceleași file glyphs și același contract de review.',
  activity:'Activity Git real, prin hook-ul și modelul existente. Branch input și textarea sunt în meniurile compacte; citirile și mutațiile sunt capturate local.',
  'activity-empty':'Repository local inițializat cu detached HEAD și listă de branch-uri goală. Nu se inventează o selecție; crearea cere un nume valid.',
  'activity-default':'Branch-ul curent este main. Commit cere confirmarea existentei politici; anularea nu trimite cererea Git.',
};
function cardDiffs(scenario:Scenario):CodevalancheWorkspaceCompareResult['files'] {
  const path=scenario==='long'?'components/ui/controls/LongNamedInteractionConsistencyAndKeyboardFocusSurface.tsx':filePath;
  return [CodevalancheWorkspaceFileDiffSchema.parse({path,status:'modified',beforeLineCount:12,afterLineCount:13,lineDelta:1,diffSha256:sha,previewLines:[],hunks:[
    {id:'hunk_'+ '1'.repeat(32),header:'@@ -1,2 +1,3 @@',oldStart:1,oldCount:2,newStart:1,newCount:3,lines:[{type:'remove',value:'const gap = 8;'},{type:'add',value:'const gap = 12;'},{type:'add',value:'const focusVisible = true;'},{type:'context',value:'export { gap };'}],truncated:false},
    {id:'hunk_'+ '2'.repeat(32),header:'@@ -10,1 +11,1 @@',oldStart:10,oldCount:1,newStart:11,newCount:1,lines:[{type:'remove',value:'outline: none;'},{type:'add',value:'outline: 2px solid currentColor;'}],truncated:false},
  ]}),CodevalancheWorkspaceFileDiffSchema.parse({path:'docs/review.md',status:'added',beforeLineCount:0,afterLineCount:1,lineDelta:1,previewLines:[{type:'add',value:'Păstrează comportamentele existente.'}]})];
}
function snapshot(scenario:Scenario):CodevalancheStudioGitChangesSnapshot {
  const clean=scenario==='clean';
  return {repositoryRoot:'C:/review/project',headSha:'a'.repeat(40),statusToken:'review-git-status-v1',staged:clean?[]:[{path:'docs/review.md',indexStatus:'A',worktreeStatus:' ',renamedFrom:null}],unstaged:clean?[]:[{path:filePath,indexStatus:' ',worktreeStatus:'M',renamedFrom:null}],untracked:clean?[]:[{path:'assets/reference.svg',indexStatus:'?',worktreeStatus:'?',renamedFrom:null}],diffTotals:null};
}
function branches(scenario:Scenario):{ok:true;branches:CodevalancheGitBranchReadModel} {
  const branch=(name:string,isHead:boolean,holder:string|null):CodevalancheGitBranchReadModel['branches'][number]=>({refName:'refs/heads/'+name,shortName:name,scope:'local',objectName:'a'.repeat(40),objectType:'commit',upstream:'origin/'+name,isHead,committerDateIso:'2026-10-02T08:00:00Z',subject:'Local example',checkedOutInWorktree:holder});
  return {ok:true,branches:{branches:[branch('main',true,'C:/review/project'),branch(scenario==='long'?'feature/extremely-long-reference-for-focus-geometry-and-keyboard-review':'feature/ui-polish',false,null),branch('feature/held-elsewhere',false,'C:/review/other-worktree')],remoteBranches:[],tags:[],worktrees:[{path:'C:/review/project',headOid:'a'.repeat(40),branch:'refs/heads/main',detached:false,bare:false,locked:null,prunable:null},{path:'C:/review/other-worktree',headOid:'a'.repeat(40),branch:'refs/heads/feature/held-elsewhere',detached:false,bare:false,locked:null,prunable:null}]}};
}
function activityState(scenario:Scenario):CodevalancheStudioActivityGitRepositoryState {
  const current=scenario==='activity-empty'?null:scenario==='activity-default'?'main':'feature/ui-polish';
  return {initialized:true,repositoryRoot:'C:/review/project',headSha:'a'.repeat(40),currentBranch:current,detached:current===null,defaultBranch:'main',upstream:current?'origin/'+current:null,ahead:0,behind:0,staged:1,unstaged:1,untracked:0,conflicted:0,dirty:true,remotes:['origin'],branches:current===null?[]:[{name:'main',kind:'local',current:current==='main',upstream:'origin/main',worktreePath:'C:/review/project'},{name:'feature/ui-polish',kind:'local',current:current==='feature/ui-polish',upstream:'origin/feature/ui-polish',worktreePath:null},{name:'feature/held-elsewhere',kind:'local',current:false,upstream:null,worktreePath:'C:/review/other-worktree'}]};
}
const patch='diff --git a/components/ui/button.tsx b/components/ui/button.tsx\n--- a/components/ui/button.tsx\n+++ b/components/ui/button.tsx\n@@ -1,2 +1,3 @@\n-const gap = 8;\n+const gap = 12;\n+const focusVisible = true;\n export { gap };';
const css=`
.review-git-fixture{display:flex;flex-direction:column;height:100vh;min-height:0;overflow:auto;background:var(--ui-bg-page);color:var(--ui-text-primary)}
.review-git-context{display:flex;min-height:48px;align-items:center;justify-content:space-between;gap:16px;padding:8px 20px;border-bottom:1px solid var(--ui-border-subtle);font-size:11px;color:var(--ui-text-muted)}
.review-git-context strong{font-size:12px;font-weight:600;color:var(--ui-text-primary)}
.review-git-column{width:calc(100% - 48px);max-width:760px;margin:24px auto;display:flex;flex-direction:column;gap:18px}
.review-git-heading{margin:0 0 8px;font-size:18px;line-height:1.4;font-weight:600}
.review-git-description{margin:0;font-size:12px;line-height:1.6;color:var(--ui-text-secondary)}
.review-git-panel{display:flex;min-width:0;height:540px;overflow:hidden;border:1px solid var(--ui-border-subtle);border-radius:var(--ui-radius-md);background:var(--ui-bg-surface)}
.review-git-branches{min-width:0;overflow:hidden;border:1px solid var(--ui-border-subtle);border-radius:var(--ui-radius-md);background:var(--ui-bg-surface);font-size:14px;line-height:20px}
.review-git-receipt{margin:0;padding:12px 16px;border:1px solid var(--ui-border-subtle);border-radius:var(--ui-radius-sm);background:var(--ui-bg-surface);font-size:11px;line-height:1.6;overflow-wrap:anywhere;color:var(--ui-text-secondary)}
@media(max-width:540px){.review-git-context{padding:8px 16px;gap:4px;flex-wrap:wrap}.review-git-column{width:calc(100% - 32px);margin-block:20px}}
`;
function GitReviewScene({scenario}:{scenario:Scenario}) {
  const [collapsed,setCollapsed]=useState(false),[decisions,setDecisions]=useState<Record<string,'accepted'|'rejected'>>({});
  const [receipt,setReceipt]=useState(initialReceipt),[requests,setRequests]=useState<unknown[]>([]);
  const diffs=useMemo(()=>cardDiffs(scenario),[scenario]);
  useLayoutEffect(()=>{
    const original=window.fetch;
    window.fetch=async (target,init)=>{
      const targetUrl=new URL(typeof target==='string'?target:target instanceof URL?target.href:target.url,location.origin),method=init?.method??'GET';
      const request={method,path:targetUrl.pathname,view:targetUrl.searchParams.get('view'),query:targetUrl.search,body:init?.body?JSON.parse(String(init.body)):null};
      setRequests(current=>[...current,request]);
      const answer=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
      if(targetUrl.origin!==location.origin||!targetUrl.pathname.startsWith('/api/codevalanche/workspaces/'+workspaceId+'/'))return answer({ok:false,code:'fixture_refused',error:'Preview local: ruta nu este permisă.'},403);
      if(method!=='GET'){setReceipt('Cerere de modificare capturată și refuzată local: '+JSON.stringify(request.body));return answer({ok:false,code:'fixture_read_only',error:'Preview numai pentru evaluare: operația nu a fost executată.'},409)}
      if(targetUrl.pathname.endsWith('/pull-requests'))return answer({ok:true,pullRequests:[]});
      if(request.view==='settings')return answer({settings:{effective:{createDraftPullRequests:true,branchPrefix:'review/',watchAndFixPullRequests:false,autoMergeWhenReady:false,pullRequestMergeMethod:'squash'}}});
      if(request.view==='activity-git')return answer({ok:true,state:activityState(scenario)});
      if(scenario==='unavailable')return answer({ok:false,code:'branches_unavailable',error:'Datele Git sunt indisponibile în acest scenariu local.'},503);
      if(request.view==='branches')return answer(branches(scenario));
      if(request.view==='changes')return answer({ok:true,changes:snapshot(scenario)});
      if(request.view==='diff'){
        const control=buildCodevalancheDiffWhitespaceControl(resolveCodevalancheDiffIgnoreWhitespace({persistedDefault:false,override:targetUrl.searchParams.get('ignoreWhitespace')==='1'?'on':targetUrl.searchParams.get('ignoreWhitespace')==='0'?'off':null}));
        return answer({ok:true,diff:{patch:scenario==='long'?patch+'\n'+Array.from({length:800},(_,index)=>' context line '+index).join('\n'):patch,whitespaceControl:control,hunks:[{index:0,header:'@@ -1,2 +1,3 @@',added:2,deleted:1}],binary:false}});
      }
      return answer({ok:false,code:'fixture_refused',error:'Preview local: citire neconfigurată.'},403);
    };
    return()=>{window.fetch=original};
  },[scenario]);
  const recordFile=(run:string,path:string,decision:'accepted'|'rejected',diffSha?:string|null,operationId?:string|null)=>{setDecisions(current=>({...current,[buildAiReviewDecisionKey(run,path,diffSha,operationId)]:decision}));setReceipt('Decizie de fișier în ledger-ul local: '+decision+' · '+path)};
  const recordHunk=(run:string,path:string,hunk:string,decision:'accepted'|'rejected',diffSha:string)=>{setDecisions(current=>({...current,[buildAiReviewHunkDecisionKey(run,path,diffSha,hunk)]:decision}));setReceipt('Decizie de hunk în ledger-ul local: '+decision+' · '+hunk)};
  const showBranches=scenario==='branches'||scenario==='blocked';
  const showActivity=scenario.startsWith('activity');
  const showCard=!showActivity&&!['branches','blocked','clean','unavailable','diff'].includes(scenario);
  return <main data-studio-viewport className="review-git-fixture" data-review-git-scenario={scenario}>
    <header className="review-git-context"><strong>Lot 19 · Git și diff review</strong><span>Componente reale · IO capturat local</span></header>
    <section className="review-git-column">
      <div><h1 className="review-git-heading">Review înainte de orice operație</h1><p className="review-git-description">{descriptions[scenario]}</p></div>
      {showCard?<div data-testid="review-git-card"><ChangedFilesCard id="review-git-card-source" messageId={messageId} changedPaths={diffs.map(diff=>diff.path)} changedFiles={[]} changedFileDiffs={diffs} workspaceId={workspaceId} conversationId="review-git-conversation" runId={runId} reviewSnapshotId={null} visualDiff={null} collapsed={collapsed} onToggle={()=>setCollapsed(value=>!value)} onUndo={identity=>setReceipt('Undo capturat numai ca intenție: '+JSON.stringify(identity))} onReviewFileDecision={recordFile} onReviewHunkDecision={recordHunk} onApplyHunkChoices={async()=>{setReceipt('Apply nu a fost executat. Fixture-ul nu oferă un snapshot aplicabil.')}} onReviewHunkComment={async()=>({status:'refused',message:'Comentariul nu este salvat în preview.'})} onReviewHunkCommentEdit={async()=>({status:'refused',message:'Comentariul nu este salvat în preview.'})} onReviewHunkCommentDelete={()=>setReceipt('Ștergerea comentariului nu a fost executată.')} aiReviewDecisions={decisions} aiReviewComments={{}}/></div>:null}
      {showActivity?<div className="review-git-branches" data-testid="review-git-activity"><CodevalancheStudioActivityGitSection workspaceId={workspaceId}/></div>:showBranches?<div className="review-git-branches" data-testid="review-git-branches"><CodevalancheStudioGitBranchPicker workspaceId={workspaceId} currentWorktreePath="C:/review/project" onSelect={ref=>setReceipt('Ref selectat local, fără checkout: '+ref)}/></div>:<div className="review-git-panel"><CodevalancheStudioGitChangesPanel workspaceId={workspaceId}/></div>}
      <p className="review-git-receipt" data-testid="review-git-receipt" role="status">{receipt}</p>
      <output data-testid="review-git-requests" hidden>{JSON.stringify(requests)}</output>
    </section>
  </main>;
}
function GitReviewFixture() {
  const [scenario,setScenario]=useState<Scenario>('overview'),[annotating,setAnnotating]=useState(false);
  const readySent=useRef(false),version=reviewWindow.REVIEW_VERSION;
  useEffect(()=>{document.documentElement.dataset.reviewScenario=scenario;document.documentElement.dir=scenario==='rtl'?'rtl':'ltr'},[scenario]);
  useEffect(()=>{
    const receive=(event:MessageEvent)=>{if(event.source!==window.parent||event.origin!==location.origin||event.data?.type!=='review-settings')return;document.documentElement.classList.toggle('dark',event.data.theme==='dark');document.documentElement.dataset.reviewReduce=event.data.reducedMotion?'true':'false';setAnnotating(Boolean(event.data.annotating));if(scenarios.has(event.data.scenario)&&event.data.scenario!==scenario)setScenario(event.data.scenario as Scenario)};
    window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive);
  },[scenario]);
  useEffect(()=>{if(readySent.current)return;readySent.current=true;window.parent.postMessage({type:'review-ready',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID},location.origin)},[version]);
  useEffect(()=>{
    if(!annotating)return;
    const select=(event:MouseEvent)=>{const target=(event.target as HTMLElement).closest('button,input,a,summary,[data-testid]') as HTMLElement|null;if(!target)return;event.preventDefault();event.stopPropagation();document.querySelectorAll('[data-review-selected]').forEach(el=>el.removeAttribute('data-review-selected'));target.setAttribute('data-review-selected','true');const testId=target.getAttribute('data-testid'),aria=target.getAttribute('aria-label');const selector=target.id?'#'+CSS.escape(target.id):testId?'[data-testid='+JSON.stringify(testId)+']':aria?target.tagName.toLowerCase()+'[aria-label='+JSON.stringify(aria)+']':buildElementPath(target);const label=aria||target.textContent?.trim().slice(0,100)||testId||target.tagName.toLowerCase();window.parent.postMessage({type:'review-element',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID,element:{selector,label},scenario},location.origin)};
    const cancel=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();window.parent.postMessage({type:'review-selection-cancel',version,candidateId:reviewWindow.REVIEW_CANDIDATE_ID},location.origin)}};
    document.addEventListener('click',select,true);document.addEventListener('keydown',cancel,true);return()=>{document.removeEventListener('click',select,true);document.removeEventListener('keydown',cancel,true)};
  },[annotating,scenario,version]);
  return <><style>{css}</style><GitReviewScene key={scenario} scenario={scenario}/></>;
}
function buildElementPath(element:HTMLElement):string {const parts:string[]=[];let current:HTMLElement|null=element;while(current&&current!==document.body){const tag=current.tagName.toLowerCase(),siblings=current.parentElement?Array.from(current.parentElement.children).filter(child=>child.tagName===current!.tagName):[current];parts.unshift(tag+':nth-of-type('+(siblings.indexOf(current)+1)+')');current=current.parentElement}return 'body > '+parts.join(' > ')}
export function runGitReviewFixture(){createRoot(document.getElementById('root')!).render(<GitReviewFixture/>)}
