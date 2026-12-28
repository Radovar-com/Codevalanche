import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Team keeps keyboard navigation inside the list after Show all and +N more", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioTeamPanel as Panel } from "@/app/studio/_components/CodevalancheStudioTeamPanel"
      import { buildCodevalancheStudioTeam, CODEVALANCHE_STUDIO_TEAM_NO_FILTER as NONE } from "@/app/studio/_components/codevalancheStudioTeamModel"
      window.fetch = async url => {
        if (String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      window.opened = []
      const tasks = Array.from({length:11}, (_, i) => ({
        title:"Check invoice "+(101+i), state:"running", ownerStatus:{group:"working"},
        assignmentId:"a"+i, conversationId:"chat"+i, modelId:"auto"
      }))
      function Fixture(){
        const [filter,setFilter] = React.useState(NONE)
        const team = buildCodevalancheStudioTeam({
          workspaceId:"atlas", coordinatorTitle:"Coordinator", overview:{tasks, coordinatorConversationId:"coord"},
          running:[], view:{waiting:[], waitingConversationIds:[]}
        })
        return <main className="flex flex-col p-3" style={{height:480}}>
          <Panel team={team} filter={filter} onFilter={setFilter} top={0} row={null} onLeave={()=>{}}
            models={[]} modelLabel={id=>id} failed={false} staleSinceMs={null} onRetry={()=>{}}
            hrefOf={row=>"#"+row.conversationId} onOpen={(event,row)=>{event.preventDefault();window.opened.push(row.conversationId)}}/>
        </main>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:480,height:480},language:"en",theme:"light",
  })
  page.setDefaultTimeout(6000)
  const search = page.getByTestId("team-search")
  const rows = page.locator("[data-team-row]")
  const more = page.getByTestId("team-more-working")
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/team-focus-"+n+".png",animations:"disabled"})
  }
  const focus = () => page.evaluate(() => document.activeElement?.getAttribute("data-conversation-id")
    ?? document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName)
  const tabTo = async (target:typeof search) => {
    for(let i=0;i<18;i++){
      if (await target.evaluate(node => node === document.activeElement)) return
      await page.keyboard.press("Tab")
    }
    assert.fail("Unreachable by Tab: "+String(target))
  }
  await more.waitFor()
  assert.equal(await rows.count(),8)
  await tabTo(search)
  await page.keyboard.type("999")
  const clear = page.getByTestId("team-no-match").getByRole("button",{name:"Show all"})
  await clear.waitFor()
  await tabTo(clear)
  await shot(1)
  await page.keyboard.press("Enter")
  await more.waitFor()
  await shot(2)
  assert.equal(await search.inputValue(),"")
  assert.equal(await rows.count(),8)
  const afterClear = await focus()

  await tabTo(more)
  await shot(3)
  await page.keyboard.press("Enter")
  await rows.nth(10).waitFor({state:"attached"})
  await shot(4)
  assert.equal(await rows.count(),11)
  const afterMore = await focus()
  assert.deepEqual(await page.evaluate(()=>(window as typeof window & {opened:string[]}).opened),[])
  assert.deepEqual({afterClear,afterMore},{afterClear:"team-search",afterMore:"chat8"})
  assert.ok(await rows.nth(8).evaluate(row => {
    const rect = row.getBoundingClientRect()
    return row.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))
  }))
  await page.keyboard.press("ArrowDown")
  assert.equal(await focus(),"chat9")
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.evaluate(()=>(window as typeof window & {opened:string[]}).opened),["chat9"])
  assert.deepEqual(errors,[])
})
