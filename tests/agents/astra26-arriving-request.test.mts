import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Team displays incoming decisions in full even before it can move a focused row", async t => {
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
        {conversationId:"chat0", kind:"question", of:1, question:{questions:[{prompt:"Should the mobile version ship on Monday or wait for the results of the accessibility review on Friday?"}]}},
        {conversationId:"chat1", kind:"approval", of:1, approval:{commandPreview:"npm run build --workspace product-docs -- --check-links --strict --only public"}}
      ]
      function Fixture(){
        const [filter,setFilter] = React.useState(NONE)
        const [waiting,update] = React.useState([])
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
    initialCss:await onboardingBrowserCss(),viewport:{width:348,height:480},language:"en",theme:"light",
  })
  page.setDefaultTimeout(6000)

  const shot = async (n:number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/arriving-request-"+n+".png",animations:"disabled"})
  }
  const update = (n:number) => page.evaluate(count => Reflect.get(window,"showRequests")(count),n)
  const list = page.getByTestId("team-section-working")
  const ask = list.locator('[data-conversation-id="chat0"]')
  const approve = list.locator('[data-conversation-id="chat1"]')
  await ask.focus()
  const top = (await ask.boundingBox())!.y
  await shot(1)
  await update(2)
  await ask.getByText(/Question ·/).waitFor()
  await approve.getByText(/Approval ·/).waitFor()
  await page.evaluate(()=>document.fonts.ready.then(()=>true))
  await shot(2)
  const fits = await list.locator('[data-state=asks] span[title]').evaluateAll(nodes =>
    nodes.filter(n=>n.textContent?.match(/^(Approval|Question) ·/)).map(n=>n.scrollWidth<=n.clientWidth+1))
  assert.equal(await ask.evaluate(n=>n===document.activeElement),true)
  assert.equal((await ask.boundingBox())!.y,top)
  assert.match(await ask.innerText(),/Friday/)
  assert.match(await approve.innerText(),/public/)
  await ask.press("Enter")
  await update(0)
  await ask.getByText(/Question ·/).waitFor({state:"detached"})
  await shot(3)
  assert.doesNotMatch(await list.innerText(),/Question ·|Approval ·/)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"opened")),["chat0"])
  assert.deepEqual(errors,[])
  assert.deepEqual(fits,[true,true])
})