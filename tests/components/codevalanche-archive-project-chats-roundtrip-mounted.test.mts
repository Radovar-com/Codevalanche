import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// MENIURI-24n (T1): "Archive project" closes the project's tabs and archives only the chats that
// were not archived yet; "Bring back" returns exactly those, and an old archive (no record) still comes back.
test("archive project closes its tabs, Bring back returns only the chats it archived", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: `
      import {archiveCodevalancheStudioProject, unarchiveCodevalancheStudioProject} from '@/app/studio/_components/project-settings/codevalancheStudioArchiveProject';
      import {readCodevalancheStudioProjectTabs, updateCodevalancheStudioProjectTabs} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
      updateCodevalancheStudioProjectTabs(()=>({tabs:[{workspaceId:'p',name:'P',conversationId:'live'},{workspaceId:'q',name:'Q',conversationId:'x'}],closed:[],home:null}));
      window.__run=async()=>{
        const archived=await archiveCodevalancheStudioProject({workspaceId:'p',coordinatorOn:false});
        const afterArchive={tabs:readCodevalancheStudioProjectTabs().tabs.map(tab=>tab.workspaceId),mutations:[...window.__mutations],chats:localStorage.getItem('codevalanche-studio:archived-project-chats:v1')};
        window.__mutations.length=0;
        const back=await unarchiveCodevalancheStudioProject('p');
        const old=await unarchiveCodevalancheStudioProject('never-recorded');
        return {archived,afterArchive,back,old,restored:[...window.__mutations],chats:localStorage.getItem('codevalanche-studio:archived-project-chats:v1'),projects:localStorage.getItem('codevalanche-studio:archived-projects:v1')};
      };
      globalThis.__ready=true;
    `,
    stubsByModule: {
      "app/studio/_components/codevalancheStudioConversationData": `window.__mutations=[];
        const rows=[{id:'live',archived:false,deletedAt:null},{id:'before',archived:true,deletedAt:null},{id:'gone',archived:false,deletedAt:'2026-11-01'}];
        exports.fetchWorkspaceConversationList=async input=>input.workspaceId==='p'?structuredClone(rows):[];
        exports.mutateConversation=async input=>{window.__mutations.push([input.conversationId,input.body.archived]);
          const row=rows.find(row=>row.id===input.conversationId);row.archived=input.body.archived;row.archivedWithProject=input.body.archivedWithProject?'2026-12-23T00:00:00.000Z':undefined};`,
      "app/studio/_components/codevalancheStudioProjectsSettingsModel": `exports.requestCodevalancheStudioProjectsAction=async()=>({});`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 400, height: 300 } })
  const result = await page.evaluate(() => (window as any).__run())
  assert.equal(result.archived, true)
  assert.deepEqual(result.afterArchive.tabs, ["q"], "the archived project's tab closes")
  assert.deepEqual(result.afterArchive.mutations, [["live", true]], "only the chat still open is archived")
  // Audit 6 (23 Dec 2026): the chat itself says it went with the project; the shared list keeps no ids any more.
  assert.equal(result.afterArchive.chats, JSON.stringify({ p: [] }))
  assert.equal(result.back, true)
  assert.equal(result.old, true, "an archive from an older version comes back without error")
  assert.deepEqual(result.restored, [["live", false]], "the chat archived before stays archived")
  assert.equal(result.chats, "{}")
  assert.equal(result.projects, "{}")
  assert.deepEqual(errors, [])
})
