import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"
import { english } from "../../../../tests/helpers/mixBrowser.mts"

test("the originals inspector seeks edited uses, previews the source and releases every URL", { timeout: 60_000 }, async () => {
  const script = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import {createRoot} from "react-dom/client"
    import {OriginalFiles} from "./app/studio/_components/video/OriginalFiles.tsx"
    import {collectOriginals,attachOriginals} from "./app/studio/_components/video/media/originals.ts"
    import {inspect,join} from "./app/studio/_components/video/media/join.ts"
    import "./app/studio/_components/video/editor.css"
    import "./app/studio/_components/video/layerCut.css"
    window.start = async function(){
      const root=createRoot(document.getElementById("panel"))
      const signal=new AbortController().signal
      const canvas=new OffscreenCanvas(160,90)
      const context=canvas.getContext("2d")
      context.fillStyle="red"
      context.fillRect(0,0,160,90)
      const image=new File([await canvas.convertToBlob()], "Écran"+"-1".repeat(90)+".png",{type:"image/png"})
      const photo={...await inspect(image,signal),ms:600}
      const film=new File([await join([photo],"youtube",signal,()=>{})],"Scene.mp4",{type:"video/mp4"})
      const parts=collectOriginals([photo, await inspect(film,signal)])
      const file=attachOriginals(new File(["proxy"],"proxy.mp4"),parts)
      const montage={segments:[{id:"s600",startMs:740,endMs:1100},{id:"s0",startMs:0,endMs:300},
        {id:"s300",startMs:300,endMs:600}],variants:[]}
      const l=Object.assign(key=>key, {formatLocale:"ro"})
      const create=URL.createObjectURL.bind(URL), revoke=URL.revokeObjectURL.bind(URL)
      const live=new Map()
      URL.createObjectURL = source=>{const url=create(source);live.set(url,source);return url}
      URL.revokeObjectURL = url=>{live.delete(url);revoke(url)}
      let time=0
      function seek(t){time=t;render()}
      function render(legacy=false,disabled=false){
        root.render(<OriginalFiles file={legacy?film:file} montage={montage} l={l} disabled={disabled} time={time} seek={seek}/>)
      }
      window.control={render,stop:()=>root.unmount(),time:()=>time,live:()=>live.size,
        identity:url=>live.get(url)===film?"movie":live.get(url)===image?"photo":"other"}
      render(true)
    }
  ` }, jsx: "automatic", plugins: [english], minify: true, bundle: true, write: false, outdir: "out", define: { "process.env.NODE_ENV": '"production"' } })
  const browser = await chromium.launch({ headless: true, args: ["--disable-background-networking", "--disable-sync"] })
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", acceptDownloads: false })
    const url = "https://mix.invalid/"
    await context.route("**/*", route => route.request().url() === url ? route.fulfill({ contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><body class="cvcut"><div id="panel" class="mix-inspector" style="width:246px"></div>' }) : route.abort())
    await context.addInitScript({ content: script.outputFiles.find(f => f.path.endsWith(".js"))!.text })
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const errors: string[] = []
    page.on("pageerror", e => errors.push(e.message))
    await page.goto(url)
    await page.addStyleTag({ content: script.outputFiles.find(f => f.path.endsWith(".css"))!.text })
    await page.evaluate("window.start()")
    await page.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
    const details = page.getByTestId("mix-originals")
    assert.equal(await details.count(), 0)
    await page.evaluate("window.control.render()")
    const summary = details.locator("summary")
    await summary.waitFor()
    assert.match(await summary.innerText(), /mix.revision.originals/)
    assert.equal(await page.evaluate("control.live()"), 0)
    await summary.click()
    const movie = details.locator("video")
    await movie.waitFor()
    await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 0.13)
    assert.deepEqual(await movie.evaluate(v => v instanceof HTMLVideoElement &&
      [v.controls, v.autoplay, v.paused, v.currentTime]), [true,false,true,0.14])
    assert.match(await details.innerText(), /00:00\.140.*00:00\.500/)
    const link = details.getByTestId("mix-original-download")
    assert.equal(await link.getAttribute("download"), "Scene.mp4")
    assert.equal(await page.evaluate('control.identity(document.querySelector("a").href)'), "movie")
    const before = await link.getAttribute("href")
    await details.getByTestId("mix-original-use-1").click()
    await details.locator("img").waitFor()
    await page.waitForFunction(() => document.querySelector("img")?.naturalWidth === 160)
    assert.equal(await page.evaluate("control.time()"), 360)
    assert.equal(await page.evaluate('control.identity(document.querySelector("a").href)'), "photo")
    assert.equal(await page.evaluate("control.live()"), 1)
    assert.notEqual(await link.getAttribute("href"), before)
    assert.ok(await details.evaluate(d => d.scrollWidth <= d.clientWidth))
    await details.getByTestId("mix-original-use-2").click()
    await page.waitForFunction('control.time()===660')
    assert.match(await details.innerText(), /00:00\.300.*00:00\.600/)
    await summary.click()
    await page.waitForFunction("control.live()===0")
    await summary.click()
    await page.waitForFunction("control.live()===1")
    await page.evaluate("control.render(false,true)")
    await page.waitForFunction("control.live()===0")
    assert.equal(await details.locator("a[href], button:enabled").count(), 0)
    await page.evaluate("control.render()")
    await page.waitForFunction("control.live()===1")
    await page.evaluate("control.stop()")
    assert.equal(await page.evaluate("control.live()"), 0)
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
