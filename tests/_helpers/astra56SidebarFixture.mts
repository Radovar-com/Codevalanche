import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "./codevalancheChromiumComponentBundle.mts"

/** Synthetic summaries; real sidebar, list, row, search, menus and dialogs. No account or native host. */
export function astra56SidebarInput({ count = 50, nested = false } = {}) {
  return {
    entry: `
      import React from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
      import {CodevalancheStudioConversationSidebar} from '@/app/studio/_components/CodevalancheStudioConversationSidebar';
      import {TooltipProvider} from '@/components/ui/tooltip';
      const noop=()=>{};
      const count=Number(new URL(location.href).searchParams.get('count')||${count});
      const workspaces=Array.from({length:20},(_,i)=>({id:'folder-'+i,name:'Folder '+i,slug:'folder-'+i,rootDir:'/synthetic/folder-'+i,createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z',gitInitialized:false}));
      const entries=Object.fromEntries(workspaces.map(w=>[w.id,[]]));
      for(let i=0;i<count;i++) { const workspace=workspaces[i%20]; entries[workspace.id].push({id:'chat-'+i,workspaceId:workspace.id,title:'Conversation '+i+' عنوان محادثة طويل للاختبار',pinned:false,archived:false,createdAt:new Date(Date.UTC(2026,0,1)-i*60000).toISOString(),updatedAt:new Date(Date.UTC(2026,0,1)-i*60000).toISOString(),readAt:'2030-01-01T00:00:00Z',lastRunId:null,lastActivityId:null,forkedFromConversationId:null}); }
      ${nested ? "Object.assign(entries['folder-0'][1], {sideChat:true, forkedFromConversationId:'chat-0', lastRunId:'synthetic-run'});" : ""}
      window.__fixture={entries,workspaces,actions:[],navigation:[],count};
      window.fetch=async (url,init)=>{const u=new URL(String(url),location.href);const match=u.pathname.match(/workspaces\\/([^/]+)\\/conversations(?:\\/([^/]+))?/);let data={ok:true};if(match){if(init?.method==='PATCH'){window.__fixture.actions.push({workspaceId:match[1],conversationId:match[2],body:JSON.parse(init.body)});}else if(u.pathname.endsWith('/search')) data.results=[];else data.conversations=entries[match[1]]||[];}return new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}})};

      let render;
      function App(){const [selected,setSelected]=React.useState('chat-0');render=setSelected;return <TooltipProvider><CodevalancheStudioConversationSidebar workspaces={workspaces} selectedWorkspace={workspaces[0]} conversations={entries['folder-0']} selectedConversationId={selected} onOpenConversation={c=>{setSelected(c.id);window.__fixture.navigation.push(c.id);return true}} onNavigateConversation={noop} onNewProject={noop} setError={noop}/></TooltipProvider>}
      const root=createRoot(document.getElementById('root'));
      window.__fixture.mount=()=>flushSync(()=>root.render(<App/>));
      window.__fixture.mount();window.__ready=true;
    `,
    stubsBySpec: {
      "next/link": `const React=require('react');module.exports=React.forwardRef(({prefetch,...p},ref)=>React.createElement('a',{...p,ref}));`,
      "next/navigation": `exports.useRouter=()=>({push:href=>window.__fixture.navigation.push(href),refresh(){},replace(){},prefetch(){}});`,
      "next/dynamic": `module.exports=()=>()=>null;`,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/boot/CodevalancheStudioBootGate": `exports.useCodevalancheStudioBootHold=()=>()=>{};`,
      "app/studio/_components/boot/CodevalancheStudioFirstSurfaceReadiness": `exports.useCodevalancheStudioFirstSurfaceReadiness=()=>({identityAdmitted:true,revealed:true});`,
      "app/studio/_components/CodevalancheStudioSidebarAccountMenu": `exports.CodevalancheStudioSidebarAccountMenu=()=>null;`,
      "app/studio/_components/CodevalancheGuestAdoptionDialog": `exports.CodevalancheGuestAdoptionSidebarRow=()=>null;`,
      "app/studio/_components/CodevalancheLogoutConfirmDialog": `exports.CodevalancheLogoutConfirmDialog=()=>null;`,
      "app/studio/_components/useCodevalancheStudioAutomationRunVisibility": `exports.useCodevalancheStudioAutomationRunVisibility=()=>({});exports.filterCodevalancheStudioAutomationRunEntries=rows=>rows;`,
      // The hook returns the live run keys with the transient states it settled (steering stage 4).
      "app/studio/_components/useCodevalancheStudioSidebarLiveRuns": `exports.useCodevalancheStudioSidebarLiveRuns=(transientStates)=>({liveRunKeys:new Set(),attention:new Map(),transientStates});`,
      // Only the reading of unread marks is left out: the automation half is the real hook.
      "app/studio/_components/useCodevalancheStudioSidebarUnreadRefresh": `const {useCodevalancheStudioSidebarAutomationRefresh}=require('@/app/studio/_components/useCodevalancheStudioSidebarAutomationRefresh');exports.useCodevalancheStudioSidebarUnreadRefresh=input=>useCodevalancheStudioSidebarAutomationRefresh(input);`,
      "app/studio/_components/containers/studioDurableUiStateClient": `exports.hydrateStudioAppSidebarOrganizerState=async()=>({status:'ready',value:null});exports.decideStudioSidebarOrganizerHydration=()=>({mirrorAllowed:true,publishAllowed:false});exports.saveStudioAppSidebarOrganizerState=()=>{};exports.saveStudioAppSidebarOrganizerStateConfirmed=async()=>true;exports.saveStudioWorkspaceComposerDraft=()=>{};exports.toStudioUiComposerDraft=value=>value;`,
    },
  }
}

export async function astra56SidebarBundle(count=50, expanded=false, preloaded=false, arabic=false, options: { home?: boolean; nested?: boolean } = {}) {
  const input = astra56SidebarInput({count, nested: options.nested})
  // Home is now the default. These tests exercise the supported by-project bar.
  // Seed the actual view state only once so a reload must restore the user's changes.
  if (!options.home) input.entry = "localStorage.setItem('codevalanche-studio:new-bar:v1','0');\n" + input.entry
  if (expanded) input.entry = `
    const viewKey = 'codevalanche-studio:sidebar-view:' + JSON.stringify('local');
    if (!localStorage.getItem(viewKey)) {
      localStorage.setItem(viewKey, JSON.stringify({
        version: 1, scrollTop: 0, selectedConversationId: 'chat-0', rovingConversationId: null,
        isArchivedOpen: false, allProjectsVisible: true,
        expandedConversationProjectIds: Object.fromEntries(Array.from({length: 20}, (_, i) => ['folder-' + i, true])),
      }));
    }
  ` + input.entry
  if(preloaded)input.stubsByModule['app/studio/_components/useCodevalancheStudioSidebarConversations'] = `exports.forgetCodevalancheStudioSidebarConversations=()=>{};exports.useCodevalancheStudioSidebarConversations=()=>({organizerConversations:window.__fixture.entries,organizerConversationsStatus:'ready',organizerConversationsError:null,loadWorkspaceConversations:()=>{},adoptWorkspaceConversations:()=>{},hasPendingWorkspaceConversations:()=>false});`
  if(arabic) {
    delete input.stubsByModule['lib/localization/codevalancheStudioLocalization']
    input.entry=`import {installCodevalancheLocalizationSource,refreshCodevalancheLocalization} from '@/lib/localization/codevalancheLocalizationRuntime';\n`+input.entry
    input.entry=input.entry.replace('window.__fixture.mount();window.__ready=true;', `installCodevalancheLocalizationSource(async()=>({settings:{uiLocale:'ar',timeFormat:'system'},writable:true}));void refreshCodevalancheLocalization({invalidate:true}).then(()=>{window.__fixture.mount();window.__ready=true;});`)
  }
  return buildCodevalancheChromiumBundle(input)
}
