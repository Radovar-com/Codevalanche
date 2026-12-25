// The project tabs with their stylesheet, every project waiting on the owner, in a window of a chosen width.
import { mountMotionRegression } from "./codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "./codevalancheChromiumComponentBundle.mts"

export async function mountBar(t: any, options: { width: number; direction: "ltr" | "rtl"; names: string[]; rail: boolean }) {
  const mounted = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "const router={push(){}};exports.useRouter=()=>router" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
      "app/studio/_components/useCodevalancheRunningWork": `const items=${JSON.stringify(options.names.map((_, index) => ({ workspaceId: "p" + index, conversationId: "c" + index, runId: "r" + index, needsAttention: "question", attentionId: "q" + index, liveness: "live", activeChildCount: 0 })))};exports.useCodevalancheRunningWork=()=>({items})`,
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "const React=require('react');exports.CodevalancheStudioProjectIcon=()=>React.createElement('i',{style:{width:16,height:16,flex:'none'}})",
      "app/studio/_components/AgentActivity": "const React=require('react');exports.AgentActivity=()=>React.createElement('i',{style:{width:32,height:24,flex:'none'}})",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null",
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectTabBar as Bar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar';
      import {updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
      window.fetch=async()=>Response.json({ok:true,openActions:[],cards:[],ownerQuestions:[]});
      const names=${JSON.stringify(options.names)};
      const projects=names.map((name,index)=>({id:'p'+index,name,rootDir:'C:/fixture/'+index,tenantId:'tenant',ownerId:'user',createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'}));
      updateCodevalancheStudioProjectTabs(()=>({tabs:projects.map((project,index)=>({workspaceId:project.id,conversationId:'c'+index,name:project.name})),closed:[],home:null}));
      createRoot(document.getElementById('root')).render(<Bar workspaces={projects} selectedWorkspaceId="p0" selectedConversationId="c0" selectedConversationTitle="New" sidebarCollapsed={false}
        hasNavigationRail={${options.rail}} onToggleSidebar={()=>{}} onNavigateWorkspace={()=>{}} desktopActions={<div className="ms-2" style={{width:138,flex:'none'}}/>}/>);window.__ready=true;`,
  }, { viewport: { width: options.width, height: 450 }, theme: "light", direction: options.direction, language: options.direction === "rtl" ? "ar" : "en" })
  await mounted.page.locator('.cv-tab[data-active] [data-testid="project-tab"]').waitFor()
  return mounted.page
}

/** Whether a character of the active tab's name is inside every box that cuts it, and how much of the name shows. */
export const nameSeen = (page: any) => page.locator('.cv-tab[data-active] .cv-tab-name').evaluate((name: HTMLElement) => {
  const walk = document.createTreeWalker(name, NodeFilter.SHOW_TEXT), seen: string[] = []
  let first: boolean | null = null, all = 0
  for (let node = walk.nextNode(); node; node = walk.nextNode()) for (let index = 0; index < node.textContent!.length; index++) {
    const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 1)
    const box = range.getBoundingClientRect()
    let left = 0, right = innerWidth
    for (let parent = node.parentElement; parent && !parent.matches('[data-testid="project-tab-bar"]'); parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX === "visible") continue
      const edge = parent.getBoundingClientRect(); left = Math.max(left, edge.left); right = Math.min(right, edge.right)
    }
    const whole = box.left >= left - 1 && box.right <= right + 1
    first ??= whole; all++
    if (whole) seen.push(node.textContent![index]!)
  }
  return { first, seen: seen.length, all }
})
