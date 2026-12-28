import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Team keeps current decision counts when the user is still reading the previous order", async t => {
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
      const tasks = ["Documentation","Build","Translations"].map((title,i) => ({
        title, state:"running", ownerStatus:{group:"working"}, assignmentId:"a"+i, conversationId:"chat"+i, modelId:"auto"
      }))
      const requests = [
        {conversationId:"chat0", kind:"question", of:1, question:{questions:[{prompt:"Release date"}]}},
        {conversationId:"chat1", kind:"approval", of:1, approval:{commandPreview:"npm run build"}}
      ]
      function Fixture(){
        const [filter,setFilter] = React.useState(NONE)
        const [waiting,update] = React.useState(requests)
        window.showRequests = n => update(requests.slice(2-n))
        const team = buildCodevalancheStudioTeam({
          workspaceId:"atlas", coordinatorTitle:"Coordinator", overview:{tasks, coordinatorConversationId:"coord"},
          running:[], view:{waiting, waitingConversationIds:waiting.map(card=>card.conversationId)}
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
  const decide = page.getByTestId("team-section-decide")
  const ask = decide.locator('[data-conversation-id="chat0"]')
  const approve = decide.locator('[data-conversation-id="chat1"]')
  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/team-count-"+n+".png",animations:"disabled"})
  }
  await ask.waitFor()
  const heading = decide.locator("h3 span")
  const working = page.getByTestId("team-section-working").locator("h3 span")
  const counts = async () => [await heading.innerText(),await working.innerText()]
  const announce = page.getByTestId("team-panel").locator("p[role=status]")
  const update = (n:number) => page.evaluate(count => (window as typeof window & {showRequests(n:number):void}).showRequests(count),n)
  await approve.focus()
  const y = (await approve.boundingBox())!.y
  assert.deepEqual(await counts(),["2","1"])
  assert.equal(await announce.textContent(),"2 to decide")
  await shot(1)

  // The order stays put while reading. The section heads must count the current states.
  await update(1)
  await decide.locator('[data-conversation-id="chat0"][data-state="working"]').waitFor()
  await shot(2)
  assert.equal(await announce.textContent(),"1 to decide")
  assert.equal(await approve.evaluate(row => row === document.activeElement),true)
  assert.equal((await approve.boundingBox())!.y,y)
  const one = await counts()

  await update(0)
  await decide.locator('[data-conversation-id="chat1"][data-state="working"]').waitFor()
  await shot(3)
  assert.equal(await announce.textContent(),"")
  assert.equal(await approve.evaluate(row => row === document.activeElement),true)
  assert.equal((await approve.boundingBox())!.y,y)
  const none = await counts()
  await page.getByTestId("team-filter").focus()
  await decide.waitFor({state:"detached"})
  await shot(4)
  assert.equal(await working.innerText(),"3")
  assert.deepEqual(await page.evaluate(()=>(window as typeof window & {opened:string[]}).opened),[])
  assert.deepEqual(errors,[])
  assert.deepEqual({one,none},{one:["1","2"],none:["0","3"]})
})
