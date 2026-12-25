// N40, the rest: a cut project tab and a cut row of the team panel lose the end of the title, never its beginning,
// in an Arabic interface too. Control: a title in the interface's own direction.
import assert from "node:assert/strict"
import test from "node:test"
import { mountBar, nameSeen } from "../_helpers/projectTabBarMount.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const LATIN = "Notes from the monthly meeting with the accountant and the whole team", ARABIC = "مراجعة التقرير الشهري قبل اجتماع نهاية الشهر مع المحاسب والفريق"

for (const direction of ["rtl", "ltr"] as const) {
  for (const [kind, names] of Object.entries({
    latin: [LATIN, "Shop"], arabic: [ARABIC, "Shop"],
    // Names that start alike are drawn in two parts, the shared one and the one that tells them apart.
    alike: ["Atelier for the northern region north", "Atelier for the northern region south"],
  })) test(`a cut tab keeps the beginning of its name (${kind}, ${direction} interface)`, async t => {
    const name = await nameSeen(await mountBar(t, { width: 1100, direction, names, rail: true }))
    assert.ok(name.seen < name.all, "control: the name is cut")
    assert.equal(name.first, true, "its first letter is seen")
  })

  test(`a cut row of the team panel keeps the beginning of its title (${direction} interface)`, async t => {
    const row = (title: string) => ({ key: title, conversationId: title, title, sameTitle: true, apart: { place: 2 }, section: "working", state: "working", verdict: null, connection: "ok", failure: null, after: [], steps: null,
      action: null, decision: null, decisions: 0, modelId: null, updatedAt: "2026-12-22T10:00:00Z", requestId: null, assignmentId: null, verifierOf: null, verifies: null, runId: null })
    const { page } = await mountMotionRegression(t, {
      stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
      entry: `import React from 'react';import{createRoot}from'react-dom/client';
        import{CodevalancheStudioTeamPanel as Panel}from'@/app/studio/_components/CodevalancheStudioTeamPanel';
        import{CODEVALANCHE_STUDIO_TEAM_NO_FILTER as none}from'@/app/studio/_components/codevalancheStudioTeamModel';
        window.fetch=async()=>Response.json({ok:false},{status:503});
        const team={rows:${JSON.stringify([row(LATIN), row(ARABIC)])},counts:{decide:0,attention:0,working:2,waiting:0,check:0,finished:0},currentRequestId:null,pause:null,coordinatorStop:null};
        createRoot(document.getElementById('root')).render(<div style={{width:320,height:500,display:'flex'}}><Panel team={team} filter={none} onFilter={()=>{}} top={0} row={null} onLeave={()=>{}} models={[]} modelLabel={id=>id}
          hrefOf={()=>'#'} onOpen={()=>{}} failed={false} staleSinceMs={null} onRetry={()=>{}}/></div>);window.__ready=true;`,
    }, { viewport: { width: 500, height: 600 }, theme: "light", direction, language: direction === "rtl" ? "ar" : "en" })
    await page.locator("[data-team-row]").nth(1).waitFor()
    const beginnings = await page.locator("[data-team-row] [title]:has(bdi)").evaluateAll((lines: HTMLElement[]) => lines.map(line => {
      const range = document.createRange(), words = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode()!
      range.setStart(words, 0); range.setEnd(words, 1)
      const first = range.getBoundingClientRect(), box = line.getBoundingClientRect()
      return { cut: line.scrollWidth > line.clientWidth, seen: first.left >= box.left - 1 && first.right <= box.right + 1 }
    }))
    assert.deepEqual(beginnings, [{ cut: true, seen: true }, { cut: true, seen: true }], "Latin, then Arabic")
  })
}
