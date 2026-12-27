import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const base = "/api/codevalanche/workspaces"
const registry = base
const manifest = base + "/w"
const sidebar = manifest + "/conversations?archived=include"
const transcript = manifest + "/conversation?slice=1&conversationId=visible&limit=80"
const revisionHeader = "x-codevalanche-conversation-list-revision"
const storageStampHeader = "x-codevalanche-conversation-list-storage-stamp"
const transcriptHeader = "x-codevalanche-transcript-source-revision"
const transcriptRevision = "00000000-0000-4000-8000-000000000031"
const beforeRevision = "a".repeat(64)
const afterRevision = "b".repeat(64)
const storageStamp = "c".repeat(64)
const bootReads = [registry, manifest, sidebar, transcript]
const date = "2026-11-19T15:43:25.455Z"
const readAt = "2026-11-19T15:43:25.745Z"
const before = { workspace: "w", registry: ["w", "b"], model: null, title: "Other before", entries: ["New warning"], readAt: null }

// The M14 03 mount, with the actual static bootstrap and its router provider.
// Only the shell chrome and transport are doubled. The shell still mounts the
// production ConversationRow and organizer, and the route reads are recorded.
const script = await buildCodevalancheChromiumBundle({
  sourceRevision: process.env.CODEVALANCHE_VISIBLE_READ_SOURCE,
  stubsBySpec: {
    "next/link": "const React=require('react');module.exports=p=>React.createElement('a',{...p,prefetch:undefined},p.children);",
    "next/navigation": `const React=require("react");const {AppRouterContext}=require("next/dist/shared/lib/app-router-context.shared-runtime");
      const router={push(){},replace(){},refresh(){}};exports.useRouter=()=>React.useContext(AppRouterContext)||router;
      exports.useSearchParams=()=>window.probe.search;exports.notFound=()=>null;`,
  },
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/codevalanche/session/useCodevalancheSession": "exports.useCodevalancheSession=()=>window.probe.session;",
    "app/studio/_components/boot/CodevalancheStudioBootGate": "const release=()=>{};exports.useCodevalancheStudioBootHold=()=>release;",
    "app/studio/_components/useCodevalancheConversationImportSync": "exports.useCodevalancheConversationImportSync=()=>({provenance:null,load:()=>{},refreshProvenance:()=>{}});",
    "app/studio/_components/containers/studioComposerDraftStorage": "exports.readStoredComposerDraftState=()=>null;exports.readCodevalancheStudioComposerDraftPersistedDetail=()=>null;",
    "app/studio/_components/CodevalancheStudioShell": `
      const React = require("react");
      const { TooltipProvider } = require("@/components/ui/tooltip");
      const { useRouter } = require("next/navigation");
      const { ConversationRow } = require("@/app/studio/_components/CodevalancheStudioConversationRow");
      const { useCodevalancheStudioSidebarConversations } = require("@/app/studio/_components/useCodevalancheStudioSidebarConversations");
      exports.CodevalancheStudioShell = ({ workspaces, selected, routePending }) => {
        const workspace = selected.workspace;
        window.probe.refresh = useRouter().refresh;
        const sidebar = useCodevalancheStudioSidebarConversations(workspaces.map(row=>row.id), {
          workspaceId: workspace.id, conversations: selected.conversationSummaries,
        });
        const rows = sidebar.organizerConversations[workspace.id] ?? selected.conversationSummaries;
        const active = rows.find(row => row.id === selected.selectedConversationId);
        const other = rows.find(row => row.id === "other");
        window.probe.initialReport ??= selected.conversationReport;
        window.probe.currentReport = selected.conversationReport;
        window.probe.propsReadAt = selected.conversationSummaries.find(row => row.id === selected.selectedConversationId)?.readAt;
        return React.createElement(TooltipProvider, null,
          active && React.createElement(ConversationRow, { key:workspace.id, workspace, workspaceId:workspace.id, conversation:active, conversations:rows,
            isActive:true, isRouteActive:!routePending, isRunning:false, isRecentlyCompleted:false, isAwaitingApproval:false }),
          React.createElement("output",{id:"snapshot"},JSON.stringify({
            workspace:workspace.id, registry:workspaces.map(row=>row.id), model:selected.studioModelPreference?.modelId??null,
            title:other?.title, entries:selected.conversationReport.entries.map(entry=>entry.body), readAt:active?.readAt,
          })),
          React.createElement("output",{id:"report-version"},selected.conversationReport.generatedAt));
      };`,
  },
  entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { CodevalancheStudioClientBootstrap } from "@/app/studio/_components/boot/CodevalancheStudioClientBootstrap";
    import { refreshCodevalancheSession } from "@/lib/codevalanche/session/codevalancheSessionStore";

    const subject={tenantId:"tenant",userId:"account"};
    const registry=${JSON.stringify(registry)}, header=${JSON.stringify(revisionHeader)}, stampHeader=${JSON.stringify(storageStampHeader)};
    const date=${JSON.stringify(date)}, readAt=${JSON.stringify(readAt)};
    const beforeRevision=${JSON.stringify(beforeRevision)}, afterRevision=${JSON.stringify(afterRevision)}, stamp=${JSON.stringify(storageStamp)};
    const transcriptHeader=${JSON.stringify(transcriptHeader)}, transcriptRevision=${JSON.stringify(transcriptRevision)};
    const workspace=id=>({id,name:"Workspace "+id,slug:id,rootDir:"C:/fixture/"+id,templateId:"general_code_project",updatedAt:date});
    const row=(wid,id,title="Selected")=>({id,workspaceId:wid,title,titleSource:"user",pinned:false,archived:false,
      readAt:id==="visible"&&wid==="w"?null:readAt,lastActivityId:"warning",lastActivityOrder:date+"|1|warning",updatedAt:date});
    const warning={id:"message:warning",kind:"agent",title:"Claude Code",body:"New warning",createdAt:date,relatedId:null,status:"success"};
    const root=createRoot(document.getElementById("root"));
    const f=window.probe={search:new URLSearchParams("workspaceId=w&conversationId=visible"),reads:[],patches:[],witnesses:[],sliceRequests:[],release:null,
      session:{session:subject,authorized:true,sessionGeneration:1,isLoading:false},faults:[]};
    const { unstable_IdlePriority, unstable_scheduleCallback } = require('scheduler');
    f.afterReadWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
    const render=()=>flushSync(()=>root.render(<CodevalancheStudioClientBootstrap parallelReads/>));
    f.remount=()=>{flushSync(()=>root.render(null));changed=true;render();};
    f.refreshIndependently=()=>{changed=true;f.refresh();};
    f.route=wid=>{f.search=new URLSearchParams("workspaceId="+wid+"&conversationId=visible");render();};
    f.start=async mode=>{f.mode=mode;await refreshCodevalancheSession();render();};
    f.authorize=value=>{f.session={...f.session,authorized:value};render();};
    let changed=false, read=false;
    Object.defineProperty(document,"hasFocus",{value:()=>true});
    window.fetch=async (url,init)=>{
      if(url==="/api/codevalanche/auth/session") return Response.json({ok:true,session:subject});
      if(url==="/api/codevalanche-desktop/settings") return Response.json({ok:true});
      if(url===registry+"/w/conversations/visible" && init?.method==="PATCH"){
        const revision=new Headers(init.headers).get(header);
        f.patches.push({body:JSON.parse(init.body), revision});
        await new Promise(resolve=>{f.release=resolve});
        changed=f.mode==="concurrent";
        read=true;
        const receipt={...row(f.mode==="wrong-project"?"b":"w","visible"),readAt};
        const acknowledged=revision===beforeRevision && !["concurrent","legacy"].includes(f.mode);
        return Response.json({ok:true,conversation:receipt},{headers:acknowledged?{[header]:afterRevision,[stampHeader]:stamp}:{}});
      }
      const u=new URL(url,location.origin);
      const wid=u.pathname.split("/")[4];
      const expectedStamp=u.searchParams.get("conversationListStorageStamp");
      const studioWorkspace=u.searchParams.get("studioWorkspaceId");
      f.reads.push(expectedStamp ? u.pathname : url);
      if(u.pathname===registry) {
        const registryRows=[workspace("w"),workspace("b"),...(changed?[workspace("new")]:[])];
        if(studioWorkspace==="w" && f.mode!=="compat-manifest-only"){
          f.witnesses.push(expectedStamp);
          return Response.json({ok:true,workspaces:registryRows,studioSelection:{
            workspace:workspace("w"),studioModelPreference:changed?{modelId:"selected-elsewhere",reasoningEffort:null}:null,
            ...(expectedStamp===stamp&&!changed?{conversationListStorageStamp:stamp}:{}),
          }});
        }
        return Response.json({ok:true,workspaces:registryRows});
      }
      if(u.pathname===registry+"/"+wid) {
        if(expectedStamp) {
          f.witnesses.push(expectedStamp);
        }
        return Response.json({ok:true,workspace:workspace(wid),studioModelPreference:changed&&wid==="w"?{modelId:"selected-elsewhere",reasoningEffort:null}:null,
          ...(expectedStamp===stamp&&!changed?{conversationListStorageStamp:stamp}:{})});
      }
      if(u.pathname.endsWith("/conversations")) return Response.json({ok:true,conversations:[
        {...row(wid,"visible"),...(read&&wid==="w"?{readAt}:{})},row(wid,"other",changed&&wid==="w"?"Other after":"Other before"),
      ]},{headers:{[header]:read&&wid==="w"?afterRevision:beforeRevision}});
      if(u.pathname.endsWith("/conversation")) {
        if(f.mode==="reuse-transcript") {
          const revision=new Headers(init?.headers).get(transcriptHeader);
          f.sliceRequests.push(revision);
          if(read&&revision===transcriptRevision) return Response.json({ok:true,unchanged:true});
        }
        return Response.json({ok:true,slice:{selectedConversationId:u.searchParams.get("conversationId"),selectedConversationArchived:false,agentLoopHistory:[],conversationReport:{
        workspaceId:wid,workspaceName:workspace(wid).name,templateId:workspace(wid).templateId,readinessStatus:"ready",promptPresets:[],
        generatedAt:read?readAt:date,entries:changed&&wid==="w"?[warning,{...warning,id:"message:later",body:"Concurrent transcript entry"}]:[warning],
      }}},{headers:f.mode==="reuse-transcript"?{[transcriptHeader]:transcriptRevision}:{}});}
      f.faults.push(url);return Response.json({ok:false},{status:404});
    };
    f.publishAfterAck=()=>{
      changed=true;
      const sender=new BroadcastChannel("codevalanche-conversation-changes-v1");
      sender.postMessage({workspaceId:"w"});
      sender.close();
    };
    window.__ready=true;
  `,
})

for (const mode of ["pure", "reuse-transcript", "concurrent", "legacy", "compat-manifest-only", "wrong-project", "after-ack", "independent-refresh", "remount", "lost-authorization", "switch"] as const) {
  test(`visible read uses only confirmed sidebar data: ${mode}`, async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, script)
    await page.evaluate(mode => (window as any).probe.start(mode), mode)
    await page.waitForFunction(() => typeof (window as any).probe.release === "function")
    const initial = await page.evaluate(() => (window as any).probe.reads)
    assert.deepEqual([...initial].sort(), [...bootReads].sort())
    if (mode === "switch") {
      await page.evaluate(() => (window as any).probe.route("b"))
      await page.waitForFunction(() => JSON.parse(document.querySelector("#snapshot")!.textContent!).workspace === "b")
    }
    if (mode === "lost-authorization") {
      await page.evaluate(() => {
        (window as any).probe.authorize(false)
        ;(window as any).probe.authorize(true)
      })
    }
    const cut = await page.evaluate(() => (window as any).probe.reads.length)
    await page.evaluate(() => (window as any).probe.release())
    if (mode === "switch") {
      // Let the original request finish without touching the new route.
      await page.evaluate(() => (window as any).probe.afterReadWork())
    } else {
      await page.waitForFunction(value => (window as any).probe.propsReadAt === value, readAt)
      // An unconfirmed receipt (another project's row, a lost revision) shows the read only after the
      // confirming re-read lands; wait for that state rather than for the slower runner to win the race.
      await page.waitForFunction(value => JSON.parse(document.querySelector("#snapshot")!.textContent!).readAt === value, readAt)
    }
    const result = await page.evaluate(cut => ({
      reads: (window as any).probe.reads.slice(cut), patches: (window as any).probe.patches, faults: (window as any).probe.faults,
      witnesses: (window as any).probe.witnesses,
      sliceRequests: (window as any).probe.sliceRequests, generatedAt: document.querySelector("#report-version")?.textContent,
      sameReport: (window as any).probe.initialReport === (window as any).probe.currentReport,
      visible: JSON.parse(document.querySelector("#snapshot")!.textContent!),
    }), cut)
    const confirmed = ["pure", "reuse-transcript", "compat-manifest-only", "after-ack", "independent-refresh", "remount"].includes(mode)
    t.diagnostic(JSON.stringify({ mode, ...result }))
    assert.deepEqual(result.reads.sort(), confirmed || mode === "switch" ? [] : [...bootReads].sort())
    assert.deepEqual(result.patches, [{ body: { read: true, readActivity: { id: "warning", order: date + "|1|warning" } }, revision: beforeRevision }])
    assert.deepEqual(result.witnesses, [])
    if (confirmed) {
      assert.equal(result.generatedAt, date)
      assert.equal(result.sameReport, true)
    }
    const expected = mode === "concurrent"
      ? { ...before, registry: ["w", "b", "new"], model: "selected-elsewhere", title: "Other after",
        entries: ["New warning", "Concurrent transcript entry"], readAt }
      : { ...before, workspace: mode === "switch" ? "b" : "w", readAt }
    assert.deepEqual(result.visible, expected)
    assert.deepEqual(result.faults, [])

    if (mode === "after-ack") {
      await page.evaluate(() => (window as any).probe.publishAfterAck())
      await page.waitForFunction(() => JSON.parse(document.querySelector("#snapshot")!.textContent!).title === "Other after")
      const independent = await page.evaluate(cut => (window as any).probe.reads.slice(cut), cut)
      assert.deepEqual(independent, [sidebar + "&limit=200"], "an independent window event refreshes the sidebar")
    } else if (mode === "independent-refresh" || mode === "remount") {
      await page.evaluate(mode => {
        const probe = (window as any).probe
        if (mode === "remount") probe.remount()
        else probe.refreshIndependently()
      }, mode)
      await page.waitForFunction(() => {
        const snapshot = document.querySelector("#snapshot")?.textContent
        return Boolean(snapshot && JSON.parse(snapshot).entries.includes("Concurrent transcript entry"))
      })
      const independent = await page.evaluate(cut => ({
        reads: (window as any).probe.reads.slice(cut), patches: (window as any).probe.patches.length,
        visible: JSON.parse(document.querySelector("#snapshot")!.textContent!),
      }), cut)
      assert.deepEqual(independent.reads.sort(), [...bootReads].sort())
      assert.equal(independent.patches, 1)
      assert.deepEqual(independent.visible, {
        ...before, registry: ["w", "b", "new"], model: "selected-elsewhere", title: "Other after",
        entries: ["New warning", "Concurrent transcript entry"], readAt,
      })
    }
    assert.deepEqual(errors, [])
  })
}
