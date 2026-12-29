import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Team shows the number of incoming decisions before the first group can move", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioTeamPanel as Panel} from "@/app/studio/_components/CodevalancheStudioTeamPanel"
      import {buildCodevalancheStudioTeam, CODEVALANCHE_STUDIO_TEAM_NO_FILTER as filter} from "@/app/studio/_components/codevalancheStudioTeamModel"
      window.fetch = async url => {
        if (String(url?.url ?? url).endsWith("/api/codevalanche-desktop/settings")) return Response.json({})
        throw Error("Unexpected request " + url)
      }
      const tasks=["Documentation","Translation"].map(title=>({title,assignmentId:title,conversationId:title,state:"running",ownerStatus:{group:"working"}}))
      function Fixture(){
        const [count,update]=React.useState(0)
        window.setRequests=update
        const waiting=count?[{conversationId:"Documentation",of:count,kind:"question",question:{questions:[{prompt:"Publish today?"}]}}]:[]
        const team=buildCodevalancheStudioTeam({workspaceId:"demo",coordinatorTitle:"Coordinator",running:[],
          overview:{tasks,coordinatorConversationId:"coord"},view:{waiting,waitingConversationIds:waiting.map(card=>card.conversationId)}})
        return <main className="flex flex-col p-3" style={{height:420}}>
          <Panel team={team} filter={filter} top={0} row={null} onLeave={()=>{}} models={[]} modelLabel={id=>id}
            failed={false} staleSinceMs={null} hrefOf={row=>"#"+row.conversationId}/>
        </main>
      }
      createRoot(document.getElementById("root")).render(<Fixture/>)
      window.__ready=true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:320,height:420},language:"en",theme:"light",
  })
  page.setDefaultTimeout(5000)
  const row=page.locator('[data-conversation-id="Documentation"]')
  const working=page.getByTestId("team-section-working").locator("h3")
  const decide=page.getByTestId("team-section-decide")
  const update=(n:number)=>page.evaluate(n=>Reflect.get(window,"setRequests")(n),n)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/arriving-count-"+n+".png",animations:"disabled"})
  }
  await row.focus()
  await page.evaluate(()=>document.fonts.ready.then(()=>true))
  const y=(await row.boundingBox())!.y
  const titles=[]
  for(const n of [2,1]){
    await update(n)
    await page.getByRole("status").filter({hasText:n+" to decide"}).waitFor({state:"attached"})
    await shot(n)
    assert.equal(await decide.count(),0)
    assert.ok(await row.evaluate(node=>document.activeElement===node))
    assert.equal((await row.boundingBox())!.y,y)
    titles.push((await working.innerText()).replace(/\s+/g," ").trim())
  }
  await page.getByTestId("team-filter").focus()
  await decide.waitFor()
  await shot(3)
  assert.doesNotMatch(await working.innerText(),/to decide/)
  assert.equal(await decide.locator("h3 span").innerText(),"1")
  assert.deepEqual(errors,[])
  assert.deepEqual(titles.map(text=>text.match(/\d+ to decide/)?.[0]),["2 to decide","1 to decide"])
})
