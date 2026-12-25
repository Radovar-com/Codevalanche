import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// Un agent terminat, cu verificarea imposibilă (views.rs owner_status: Idle + unable = needs_owner, stare done_not_verified),
// a cărui lucrare a fost deja preluată (takeover.rs show_takeovers). Rândul „stopped” este martorul care merge.
const task = { assignmentId: "f", conversationId: "chat-f", title: "Work f", state: "stopped", modelId: "small", effort: "high",
  takeover: { state: "started", by: "g" } }
for (const state of ["stopped", "done_not_verified"]) {
  const tasks = [{ ...task, state, ownerStatus: { group: state === "stopped" ? "can_close" : "needs_owner" } }]
  const team = buildCodevalancheStudioTeam({ workspaceId: "w1", running: [], coordinatorTitle: "Coordinator", view: { waiting: [], waitingConversationIds: [] }, overview: { coordinatorConversationId: "coord", tasks } } as never)
  test(`rândul (${state}) spune că lucrarea a fost preluată`, () => assert.equal(`${team.rows[0]!.section}:${team.rows[0]!.state}`, "finished:taken_over"))
  test(`detaliile (${state}) nu mai oferă preluarea`, async t => {
    const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
      stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
        "app/studio/_components/codevalancheStudioTeamContext": "exports.useCodevalancheStudioTeam=()=>({team:window.__team})",
        "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>({workspaceId:'w1',refresh(){}})" },
      entry: `import React from 'react';import {createRoot} from 'react-dom/client';
        import {CodevalancheStudioTeamThreadDetails as Details} from '@/app/studio/_components/CodevalancheStudioTeamThreadDetails';
        window.__team=${JSON.stringify(team)};window.fetch=async()=>Response.json({ok:false},{status:503});
        createRoot(document.getElementById('root')).render(<Details conversationId="chat-f" task={${JSON.stringify(tasks[0])}}/>);window.__ready=true;`,
    }), { viewport: { width: 700, height: 900 } })
    await page.getByTestId("project-thread-state").getByRole("button").click()
    await page.getByTestId("project-thread-details").waitFor()
    assert.equal(await page.getByTestId("agent-takeover").count(), 0, await page.getByTestId("project-thread-state").innerText())
  })
}
