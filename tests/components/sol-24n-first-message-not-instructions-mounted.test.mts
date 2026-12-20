// Sol 24 Nov 2026: the Coordinator takes the owner's first message as the project's goal. Opening
// the project's settings then moved that goal into Instructions ("Uită-te prin proiect și spune-mi...")
// -- a one-off request became a standing instruction for every later run. Now the settings window
// writes no Instructions and does not clear the goal; the other moves (folders, icon) still run.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("opening the project's settings never turns the first message into Instructions", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `import React from 'react'; import {createRoot} from 'react-dom/client';
      import { unstable_IdlePriority, unstable_scheduleCallback } from 'scheduler';
      window.__afterMigrationWork=()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve));
      import {useCodevalancheStudioProjectSettingsMigration as useMove} from '@/app/studio/_components/project-settings/useCodevalancheStudioProjectSettingsMigration';
      window.__requests=[];window.__changes=[];
      window.fetch=async(url,init)=>{window.__requests.push((init&&init.method||'GET')+' '+String(url)+' '+(init&&init.body||''));return Response.json({ok:true,view:{instructions:{text:'',revision:0,maxChars:12000}}})};
      const settings={view:{configured:true,lifecycle:'active',configuration:{revision:1,goal:'Uită-te prin proiect și spune-mi în 5 rânduri ce e.',localAccess:true,preapprovedFolderPaths:['C:\\Proiect'],useWorktrees:true}},
        changeConfiguration:async patch=>{window.__changes.push(patch)}};
      function Probe(){useMove({workspaceId:'w_sol',coordinatorConversationId:'cwc_coord',settings});return <p data-testid="probe">ok</p>}
      createRoot(document.getElementById('root')).render(<Probe/>);
      window.__ready=true;`,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByTestId("probe").waitFor()
  await page.evaluate(() => (window as any).__afterMigrationWork())
  const requests = await page.evaluate(() => (window as any).__requests as string[])
  assert.deepEqual(requests.filter((r: string) => /instructions/.test(r)), [], "no Instructions are written")
  const changes = await page.evaluate(() => (window as any).__changes as Record<string, unknown>[])
  assert.equal(changes.some((c) => "goal" in c), false, "the goal stays with the Coordinator")
  assert.ok(changes.every((c) => Object.keys(c).every((key) => key === "preapprovedFolderPaths")), "only the folder move may write settings")
  assert.deepEqual(errors, [])
})
