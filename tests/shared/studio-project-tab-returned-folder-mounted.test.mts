import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a project whose folder was missing at start gets its tab when it is opened again; a deleted one never does", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push(){}};exports.useRouter=()=>router",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
      "app/studio/_components/useCodevalancheRunningWork": "exports.useCodevalancheRunningWork=()=>({items:[]})",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/AgentActivity": "exports.AgentActivity=()=>null",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar'
      import {announceCodevalancheStudioWorkspaceRemoved,forgetCodevalancheStudioMissingWorkspace,readCodevalancheStudioProjectTabs,updateCodevalancheStudioProjectTabs,wasCodevalancheStudioWorkspaceRemoved}
        from '@/app/studio/_components/codevalancheStudioProjectTabsStore'
      window.fetch=async()=>Response.json({ok:true,openActions:[],cards:[],ownerQuestions:[]})
      const root=createRoot(document.getElementById('root'))
      const project=id=>({id,name:id,rootDir:'C:/fixture/'+id,tenantId:'tenant',ownerId:'user',createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'})
      const show=(ids,selected)=>flushSync(()=>root.render(<CodevalancheStudioProjectTabBar workspaces={ids.map(project)}
        selectedWorkspaceId={selected} selectedConversationId="draft-new" selectedConversationTitle="New" sidebarCollapsed={false}
        onNavigateWorkspace={()=>{}} desktopActions={null}/>))
      const tabs=()=>readCodevalancheStudioProjectTabs().tabs.map(tab=>tab.workspaceId)
      window.measure=()=>{
        updateCodevalancheStudioProjectTabs(()=>({tabs:['here','usb'].map(id=>({workspaceId:id,conversationId:'draft-new',name:id})),closed:[],home:null}))
        forgetCodevalancheStudioMissingWorkspace('usb')
        show(['here'],'here')
        updateCodevalancheStudioProjectTabs(state=>({...state}))
        const missing=tabs()
        show(['here','usb'],'usb')
        const returned={tabs:tabs(),gone:wasCodevalancheStudioWorkspaceRemoved('usb')}
        announceCodevalancheStudioWorkspaceRemoved('usb')
        show(['here','usb'],'here')
        show(['here','usb'],'usb')
        return {missing,returned,deleted:tabs()}
      }
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const result = await page.evaluate(() => Reflect.get(window, "measure")())
  assert.deepEqual(errors, [])
  assert.deepEqual(result, { missing: ["here"], returned: { tabs: ["here", "usb"], gone: false }, deleted: ["here"] })
})
