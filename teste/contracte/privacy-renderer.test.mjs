import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright'

test('scriptul nativ protejează dovezile și oprește animațiile chiar cu CSP strict', async()=>{
  const root=path.join(fs.realpathSync.native(path.join(process.env.APPDATA,'creator-desktop-test')),'contracts','privacy-'+randomUUID())
  fs.mkdirSync(root,{recursive:true})
  const previous={TEMP:process.env.TEMP,TMP:process.env.TMP}
  process.env.TEMP=root;process.env.TMP=root
  let browser
  try{
    browser=await chromium.launch({channel:'msedge',headless:true,env:{...process.env,LOCALAPPDATA:root}})
    const page=await browser.newPage()
    const script=fs.readFileSync(new URL('../../desktop/src-tauri/src/playlist_mode/initialization.js',import.meta.url),'utf8')
    let bridge=fs.readFileSync(new URL('../../desktop/src-tauri/src/desktop-host-bridge.js',import.meta.url),'utf8')
    for(const[key,value]of Object.entries({__MENU_ACTION_EVENT__:'fixture-menu',__PLATFORM__:'win32',__MOBILE_BRIDGE_AVAILABLE__:'false',__RENDERER_DRAWS_CONTROLS__:'true',__STRIP_HEIGHT__:'36',__DRAG_REGION_ATTRIBUTE__:'data-tauri-drag-region',__DEVELOPER_TOOLS_AVAILABLE__:'false'}))bridge=bridge.replaceAll(key,value)
    await page.addInitScript(bridge+'\n'+script)
    await page.goto('data:text/html,<meta http-equiv="Content-Security-Policy" content="style-src none"><span id="normal">Normal</span><span id="private"></span><input type="password" id="secret">')
    assert.equal(await page.evaluate(()=>window.__CODEVALANCHE_PLAYLIST__),true)
    await page.evaluate(()=>{document.querySelector('#private').textContent=['fixture','example.invalid'].join('@')})
    await page.waitForFunction(()=>document.querySelector('#private').getAttribute('data-playlist-private')==='true')
    assert.equal(await page.locator('#private').evaluate(el=>getComputedStyle(el).filter),'blur(8px)')
    assert.equal(await page.locator('#secret').evaluate(el=>getComputedStyle(el).filter),'blur(8px)')
    assert.equal(await page.locator('#normal').textContent(),'Normal')
    assert.equal(await page.locator('#normal').evaluate(el=>getComputedStyle(el).animationName),'none')
    assert.equal(await page.evaluate(()=>window.__CODEVALANCHE_PLAYLIST__),true)
  }finally{
    await browser?.close()
    for(const[key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value}
  }
})
