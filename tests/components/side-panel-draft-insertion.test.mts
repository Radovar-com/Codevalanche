import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a side panel insert reads the live draft and never overwrites later typing or the next conversation", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {useAgentChatSidePanel} from "@/app/studio/_components/containers/useAgentChatSidePanel"
      const box = () => document.body.appendChild(document.createElement("textarea"))
      const ref = { current: box() }
      window.results=[]
      function App(){
        const {sidePanelContent}=useAgentChatSidePanel({
          input:{selectedWorkspace:{id:"w"}, conversationId:"a", children:props =>
            <button onClick={()=> {
              const first=ref.current
              first.value="live  "
              props.onAddTerminalSelectionToChat("one")
              first.value+="!"
              props.onAddTerminalSelectionToChat("two")
              first.value+="?"
              ref.current=box()
              ref.current.value="next"
              requestAnimationFrame(()=>window.results.push(first.value,ref.current.value))
            }}>Add</button>},
          chat:{agentPrompt:"stale"}, chatInputRef:ref, dispatch:()=>{},
          patchActiveComposerDraft:({body})=>window.results.push(body),
          isActiveConversationChatStateCurrent:false, hasCurrentModelAuthority:()=>false
        })
        return sidePanelContent
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await page.getByText("Add", {exact:true}).click({timeout:5000})
  await page.waitForFunction(()=>(window as any).results.length===4, undefined,{timeout:3000})
  const first = "live  \n\none"
  const second = first + "!\n\ntwo"
  assert.deepEqual(await page.evaluate(()=>(window as any).results),[first,second,second+"?","next"])
  assert.deepEqual(errors,[])
})
