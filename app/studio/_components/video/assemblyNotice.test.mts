import test from "node:test"
import assert from "node:assert/strict"
import { chromeOnly, mixPage } from "../../../../tests/helpers/mixBrowser.mts"

const fixture = `
import { createRoot } from "react-dom/client"
import { MixAssembly } from "./app/studio/_components/video/MixAssembly.tsx"
import { init, apply } from "./lib/desktop/video/model.ts"
import { makeLayer, place, inherit } from "./app/studio/_components/video/layerState.ts"
const title = makeLayer(6000, 3000, "End card")
const voice = { ...makeLayer(6000, 3000, ""), sound:true, kind:"audio", file:new File(["v"],"voice.wav") }
const hidden = { ...makeLayer(6000, 3000, "Hidden"), hidden:true }
const base = place(init(6000, "youtube"), [title, voice, hidden, makeLayer(6000, 0, "Start")], "Stack")
const history = apply(base,[{type:"trim",id:"s0",startMs:0,endMs:4000}],"Shorten")
inherit(base.present, history.present)
const current = { history, platform:"youtube", marker:0, file:new File(["v"], "A.mp4"),
  info:{duration:6,width:160,height:90,audio:"absent",thumbnails:[]} }
const l = Object.assign(key => key, {formatLocale:"en"})
const root = createRoot(document.getElementById("app"))
root.render(<MixAssembly selection={{files:[],current}} accept="" l={l} platform="youtube" commit={()=>{}} cancel={()=>{}}/>)
`

test("before appending, identify only tracks that can reappear beyond the previous end", chromeOnly, () =>
  mixPage(fixture, async page => {
    await page.getByTestId("clip-files").waitFor()
    const text = await page.getByTestId("clip-files").innerText()
    assert.match(text, /End card/)
    assert.match(text, /voice\.wav/)
    assert.doesNotMatch(text, /Hidden|Start/)
  }))
