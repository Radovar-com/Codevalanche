import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("two drafts in one project retain their pasted conversation references through A → B → A and separate sends", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec:{
      "next/navigation":"exports.useSearchParams=()=>new URLSearchParams('workspaceId=reports')",
      "next/link":"exports.__esModule=true;exports.default='a'",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPageLink":"module.exports={}",
    },
    entry:`
      import {useState} from "react"
      import {createRoot} from "react-dom/client"
      import {useCodevalancheComposerConversationLinks} from "@/app/studio/_components/useCodevalancheComposerConversationLinks"
      import {CodevalancheComposerConversationLinks as Chips} from "@/app/studio/_components/CodevalancheConversationLinkChip"
      window.sent = []
      function App(){
        const [owner,choose] = useState("Orders")
        const [drafts,setDrafts] = useState({Orders:"",Returns:""})
        const [scope,changeUser] = useState("Shop/Alba")
        const [root,changeRoot] = useState("/work")
        window.changeUser = changeUser
        window.changeRoot = changeRoot
        const state = useCodevalancheComposerConversationLinks({ selectedWorkspace: { id: "reports", rootDir: root }, conversationId: owner,
          composerDraftStorageSubject: scope ? { tenantId: "Shop", userId: scope } : null })
        return <main className="p-6">
          <div className="mb-4 flex gap-4">{Object.keys(drafts).map(name =>
            <button key={name} type="button" aria-pressed={owner===name} className="border p-2 aria-pressed:font-bold"
              onClick={()=>choose(name)}>{name}</button>)}</div>
          <form onPasteCapture={state.onPaste} onSubmit={e=>{
            e.preventDefault()
            window.sent.push([owner,state.take(drafts[owner])])
            setDrafts({...drafts,[owner]:""})
          }}>
            <Chips links={state.links} onRemove={state.remove}/>
            <textarea className="block w-full rounded border p-2" aria-label="Message" value={drafts[owner]}
              onChange={e=>setDrafts({...drafts,[owner]:e.target.value})}/>
            <button className="mt-2 border p-2" type="submit">Send</button>
          </form>
        </main>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),viewport:{width:520,height:280},language:"en",theme:"light",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/next-draft-link-"+n+".png",animations:"disabled"})
  }
  const field = page.getByRole("textbox")
  const paste = async (link:string) => {
    await field.focus()
    assert.equal(await field.evaluate((el,text) => {
      const data = new DataTransfer()
      data.setData("text/plain",text)
      return el.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:data}))
    },link),false)
  }
  const choose = (name:string) => page.getByRole("button",{name,exact:true}).press("Enter")
  const chips = page.getByTestId("composer-conversation-links")
  const a = "[January](codevalanche://conversation/jan-2026)"
  const b = "[February](codevalanche://conversation/feb-2026)"
  await field.fill("Compare orders with")
  await paste(a)
  await chips.getByText("January").waitFor()
  await shot(1)
  await choose("Returns")
  assert.equal(await chips.count(),0)
  await field.fill("Check returns against")
  await paste(b)
  await chips.getByText("February").waitFor()
  await shot(2)
  await choose("Orders")
  await shot(3)
  const first = await chips.allTextContents()
  assert.equal(await field.inputValue(),"Compare orders with")
  await choose("Send")
  assert.equal(await chips.count(),0)
  await choose("Returns")
  await shot(4)
  const second = await chips.allTextContents()
  assert.equal(await field.inputValue(),"Check returns against")
  await choose("Send")
  await choose("Orders")
  assert.equal(await chips.count(),0)
  const switchTo = async (method:string, value:string) => page.evaluate(async ([m,v])=>{
    Reflect.get(window,m)(v)
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  },[method,value])
  await paste(a)
  await paste(a)
  assert.equal(await chips.locator("button").count(),1)
  await chips.locator("button").press("Enter")
  await choose("Returns")
  await choose("Orders")
  assert.equal(await chips.count(),0)
  await paste(a)
  await switchTo("changeRoot","/other")
  const otherRoot = await chips.allTextContents()
  await switchTo("changeRoot","/work")
  const originalRoot = await chips.allTextContents()
  await switchTo("changeUser","Shop/Bela")
  const otherUser = await chips.allTextContents()
  await switchTo("changeUser","Shop/Alba")
  const signedBackIn = await chips.allTextContents()
  assert.deepEqual(errors,[])
  assert.deepEqual({first,second,otherRoot,originalRoot,otherUser,signedBackIn,sent:await page.evaluate(()=>(window as any).sent)},{
    first:["January"],second:["February"],otherRoot:[],originalRoot:["January"],otherUser:[],signedBackIn:[],
    sent:[["Orders","Compare orders with "+a],["Returns","Check returns against "+b]],
  })
})
