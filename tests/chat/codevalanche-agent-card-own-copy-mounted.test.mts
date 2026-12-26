import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * An agent the Coordinator starts works in its own copy, on a branch named with
 * a code ("projects/worker-d0bbaa…"). Its card says it is a copy, and the same
 * card on hover says the same place, not the branch of the project's checkout.
 */
const ENTRY = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { CodevalancheConversationHoverCard } from '@/app/studio/_components/CodevalancheConversationHoverCard'
  import { CodevalancheStudioProjectSidebarPlaceRow, projectSidebarBranchLabel, projectSidebarPlaceOf } from '@/app/studio/_components/CodevalancheStudioProjectSidebarCardParts'
  const source = { status:'working', agent:true, fast:false, worktreePath:'C:/copies/1' }
  const conversation = { id:'c', title:'Agent 1', updatedAt:'2026-12-23T07:00:00.000Z' }
  const card = (id, name, branch = projectSidebarBranchLabel(name)) => <CodevalancheConversationHoverCard conversation={conversation} workspace={{ id:'w', name:'Shop', rootDir:'C:/shop' }}
    branch={branch} modelDriverId={null} updatedLabel="1m" updatedTitle="now">
    <button data-testid={id}><CodevalancheStudioProjectSidebarPlaceRow place={projectSidebarPlaceOf({ source, branch, forked:false })} /></button>
  </CodevalancheConversationHoverCard>
  createRoot(document.getElementById('root')).render(<div style={{ display:'flex', flexDirection:'column', gap:200, alignItems:'flex-start' }}>{card('copy', 'projects/worker-d0bbaa09837d1dea97')}{card('named', 'feature/login')}</div>)
  window.__ready = true
`

test("an agent's card and its hover say it works in its own copy, without the branch code", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    entry: ENTRY,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }, { viewport: { width: 760, height: 440 } })

  for (const [id, place] of [["copy", "Own copy"], ["named", "feature/login"]]) {
    await page.getByTestId(id).hover()
    const preview = page.getByTestId("conversation-row-hover-preview")
    await preview.getByRole("group", { name: `Branch: ${place}` }).first().waitFor()
    assert.equal(await page.getByTestId(id).getByTestId("sidebar-card-branch").innerText(), place)
  }
  assert.doesNotMatch(await page.locator("#root").innerHTML(), /worker-/u)
  assert.deepEqual(errors, [])
})
