import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("clicking the displayed audio and video positions in LTR and RTL answers keeps the same second", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock":"exports.useStudioVisualDock = () => null",
      "app/studio/_components/CodevalancheStudioAssistantVideoEmbedCard":"exports.CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS = ''",
      "app/studio/_components/codevalancheStudioExternalLinkOpen":"module.exports={}",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantAudioPlayer as Audio} from "@/app/studio/_components/CodevalancheStudioAssistantAudioPlayer"
      import {CodevalancheStudioAssistantVideoFilePlayer as Video} from "@/app/studio/_components/CodevalancheStudioAssistantVideoFilePlayer"
      // No source or playback. Only duration and the playhead are supplied by the fixture.
      createRoot(document.getElementById("root")).render(
        <main className="grid grid-cols-2 gap-6 p-6">
          {["ltr","rtl"].map(dir => <section key={dir} dir={dir}>
            <p>{dir === "ltr" ? "Monthly orders" : "الطلبات الشهرية"}</p>
            <Audio title="orders.wav"/>
            <Video file={{host:"",fileName:"orders.mp4"}} title="orders.mp4"/>
          </section>)}
        </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(), viewport:{width:1120,height:600}, language:"en", theme:"light",
  })
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-rtl-"+n+".png",animations:"disabled"})
  }
  await page.locator("video").nth(1).waitFor({state:"attached"})
  await page.locator("audio,video").evaluateAll(media => {
    for(const el of media) {
      Object.defineProperties(el,{duration:{value:112}, currentTime:{value:30,writable:true}})
      el.dispatchEvent(new Event("loadedmetadata"))
      el.dispatchEvent(new Event("timeupdate"))
    }
  })
  await page.locator('[role="slider"][aria-valuenow="30"]').nth(3).waitFor()
  await shot(1)
  const readings:Record<string,number[]> = {}
  for(const [step,second] of [30,82,30].entries()){
    for(const dir of ["ltr","rtl"]){
      for(const kind of ["audio","video"]){
        const section = page.locator("section[dir="+dir+"]")
        const slider = section.getByTestId("studio-assistant-"+(kind === "video" ? "video-progress" : "audio-player"))
        // There are 28 equal bars. At 112s, the centers of bars 8 and 21 indicate 30s and 82s.
        const track = kind === "audio" ? slider.getByRole("slider") : slider
        const point = await track.evaluate((el,{kind,second,step}) => {
          const box = el.getBoundingClientRect()
          const target = kind === "audio" ? el.children[second === 30 ? 7 : 20] : el.lastElementChild!
          const mark = target.getBoundingClientRect()
          const center = mark.left + mark.width/2
          const offset = box.width*second/112
          const seek = getComputedStyle(el).direction === "rtl" ? box.right-offset : box.left+offset
          return {x:kind === "video" && step > 0 ? seek : center, y:box.top+box.height/2}
        },{kind,second,step})
        await page.mouse.click(point.x,point.y)
        const actual = await section.locator(kind).evaluate(el => (el as HTMLMediaElement).currentTime)
        readings[dir+" "+kind+" "+step] = [actual,Number(await track.getAttribute("aria-valuenow")),second]
      }
    }
    await shot(step+2)
  }
  assert.deepEqual(errors,[])
  const jumps = Object.entries(readings).filter(([, [actual,visible,expected]]) =>
    Math.abs(actual-expected)>1 || Math.abs(visible-expected)>1)
  assert.deepEqual(jumps,[])
})
