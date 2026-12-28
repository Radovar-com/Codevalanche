import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("the answer video leaves picture in picture before fullscreen, and vice versa", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioVisualDock":"exports.useStudioVisualDock = () => null",
      "app/studio/_components/CodevalancheStudioAssistantVideoEmbedCard":"exports.CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS = ''",
      "app/studio/_components/codevalancheStudioExternalLinkOpen":"module.exports={}",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioAssistantVideoFilePlayer as Video} from "@/app/studio/_components/CodevalancheStudioAssistantVideoFilePlayer"
      // No media engine or native presentation requests. Both modes are independent,
      // as on a browser that keeps the video in PiP while its wrapper fills the screen.
      let pip = null, full = null, release = null
      const trace = []
      const status = document.createElement("output")
      status.style.cssText = "position:fixed;top:8px;left:8px;background:white;color:black;z-index:99;padding:4px"
      document.body.append(status)
      const report = () => {status.textContent = "Simulated browser · PiP " + !!pip + " · Fullscreen " + !!full}
      const change = (name, action) => { trace.push(name); action(); report() }
      const leave = (name,action) => new Promise(resolve => {
        trace.push("leaving "+name)
        release = () => {change("left "+name,action); resolve()}
      })
      const closePip = () => {const old = pip; pip = null; old?.dispatchEvent(new Event("leavepictureinpicture"))}
      const closeFull = () => {full = null; document.dispatchEvent(new Event("fullscreenchange"))}
      Object.defineProperties(document,{
        fullscreenEnabled:{value:true}, fullscreenElement:{get:()=>full},
        pictureInPictureEnabled:{value:true}, pictureInPictureElement:{get:()=>pip},
        exitPictureInPicture:{value:()=>leave("pip",closePip)},
        exitFullscreen:{value:()=>leave("full",closeFull)},
      })
      Object.defineProperty(Element.prototype,"requestFullscreen",{value:async function(){
        change("full",()=>{full=this;document.dispatchEvent(new Event("fullscreenchange"))})
      }})
      Object.defineProperty(HTMLVideoElement.prototype,"requestPictureInPicture",{value:async function(){
        change("pip",()=>{pip=this;this.dispatchEvent(new Event("enterpictureinpicture"))})
      }})
      Object.defineProperty(HTMLMediaElement.prototype,"play",{value:async function(){
        this.dispatchEvent(new Event("play")); this.dispatchEvent(new Event("playing"))
      }})
      window.finish = () => {release?.();release=null}
      window.reset = () => {closePip();closeFull();trace.length=0;report()}
      window.snapshot = () => ({pip:!!pip,full:!!full,trace:[...trace]})
      report()
      createRoot(document.getElementById("root")).render(<main className="p-12">
        <Video file={{url:"data:video/mp4,",host:"",fileName:"orders.mp4"}} title="Monthly orders" />
      </main>)
      window.__ready = true
    `,
  })
  const {page,errors} = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss() + '\n[data-testid="studio-assistant-video-player"][data-fullscreen="true"] { position:fixed; inset:0; z-index:20; }',
    viewport:{width:800,height:540}, language:"en", theme:"light",
  })
  const control = (name:string) => page.getByTestId("studio-assistant-video-"+name)
  const shot = async (n:number) => {
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-video-"+n+".png",animations:"disabled"})
  }
  await control("toggle").press("Enter")
  await control("mute").press("Enter")
  await control("settings").press("Enter")
  await control("speed-menu").waitFor()
  await page.keyboard.press("Escape")
  await control("speed-menu").waitFor({state:"detached"})
  const move = async (from:string,to:string,n:number) => {
    await control(from).press("Enter")
    await shot(n)
    await control(to).press("Enter")
    await page.evaluate(() => (window as any).finish())
    // The browser event updates the simulated element synchronously. React
    // commits the corresponding controls afterwards, even without screenshots.
    await page.waitForFunction(target =>
      document.querySelector('[data-testid="studio-assistant-video-pip"]')?.getAttribute("aria-pressed") === String(target === "pip") &&
      document.querySelector('[data-testid="studio-assistant-video-player"]')?.getAttribute("data-fullscreen") === String(target === "fullscreen"),
    to, { timeout: 3500 })
    await shot(n+1)
    return page.evaluate(() => ({
      ...(window as any).snapshot(),
      pressed:document.querySelector('[data-testid="studio-assistant-video-pip"]')?.getAttribute("aria-pressed"),
      expanded:document.querySelector('[data-testid="studio-assistant-video-player"]')?.getAttribute("data-fullscreen"),
    }))
  }
  const toFull = await move("pip","fullscreen",1)
  await page.evaluate(() => (window as any).reset())
  const toPip = await move("fullscreen","pip",3)
  assert.deepEqual(errors, [])
  assert.equal(await control("player").getAttribute("data-state"), "playing")
  assert.equal(await control("mute").getAttribute("aria-pressed"), "true")
  assert.deepEqual({toFull,toPip},{
    toFull:{pip:false,full:true,trace:["pip","leaving pip","left pip","full"],pressed:"false",expanded:"true"},
    toPip:{pip:true,full:false,trace:["full","leaving full","left full","pip"],pressed:"true",expanded:"false"},
  })
})
