import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Team distinguishes a question from a request for approval before opening the two threads", async t => {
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
        window.settled = () => update(requests.slice(1))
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
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/team-requests-"+n+".png",animations:"disabled"})
  }
  await ask.waitFor()
  await shot(1)
  const [question,approval] = await Promise.all([ask.innerText(),approve.innerText()])
  assert.match(question,/Documentation/)
  assert.match(approval,/Build/)
  await ask.focus()
  await ask.press("Enter")
  await approve.focus()
  await page.evaluate(() => (window as typeof window & {settled():void}).settled())
  // The list keeps the previous order while someone reads it. Words must already be current.
  await decide.locator('[data-conversation-id="chat0"][data-state="working"]').waitFor()
  assert.equal(await approve.evaluate(row => row === document.activeElement),true)
  assert.doesNotMatch(await ask.innerText(),/Question|Release date/)
  await shot(2)
  await page.getByTestId("team-filter").focus()
  await ask.waitFor({state:"detached"})
  await page.getByTestId("team-section-working").locator('[data-conversation-id="chat0"]').waitFor()
  await shot(3)
  assert.equal(await approve.innerText(),approval)
  assert.equal(await decide.locator("[data-team-row]").count(),1)
  assert.equal(await page.getByTestId("team-list").getByText("Release date",{exact:false}).count(),0)
  await approve.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as typeof window & {opened:string[]}).opened),["chat0","chat1"])
  assert.deepEqual(errors,[])
  assert.match(question,/Question · Release date/)
  assert.match(approval,/Approval · npm run build/)
})
