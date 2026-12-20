import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { citeste, slug, ROOT } from './vitrina-piese.mjs'

const galleryUrl = new URL('/vitrina', process.env.VITRINA_URL ?? 'http://127.0.0.1:4815')
assert.ok(galleryUrl.protocol === 'http:' && galleryUrl.hostname === '127.0.0.1', 'Vitrina needs a local development server')
const response = await fetch(galleryUrl)
assert.ok(response.ok, 'Start the development Vitrina before capturing')
const pageBytes = Buffer.from(await response.arrayBuffer())
const hash=data=>createHash('sha256').update(data).digest('hex')
const {list}=citeste()
const target=path.join(ROOT,'teste/vizual/propuse/vitrina')
const browser=await chromium.launch()
const captures=[]
try {
  for(const [theme,scheme] of [['luminos','light'],['intunecat','dark']]){
    const page=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:1,colorScheme:scheme,reducedMotion:'reduce'})
    await page.goto(galleryUrl.href)
    const pieces=page.locator('code[title]').locator('xpath=../..')
    await pieces.first().waitFor()
    await page.evaluate(()=>document.fonts.ready)
    const names=await pieces.evaluateAll(els=>els.map(el=>el.querySelector(':scope > div').innerText.split('\n')[0].trim()))
    assert.deepEqual([...names].sort(),[...list.piese].sort(), 'export inventory differs')
    assert.equal(await page.evaluate(()=>document.documentElement.classList.contains('dark')),scheme==='dark','theme was not applied')
    for(const key of list.faraReferinta){
      const piece=pieces.nth(names.findIndex(name=>slug(name)===key))
      const data=await piece.screenshot({animations:'disabled',caret:'hide'})
      captures.push({theme,key,data})
    }
    await page.close()
  }
  assert.equal(captures.length,38)
  for(const {theme,key,data} of captures){
    await fs.mkdir(path.join(target,theme),{recursive:true})
    await fs.writeFile(path.join(target,theme,key+'.png'),data)
  }
  await fs.writeFile(path.join(target,'export.json'),JSON.stringify({url:galleryUrl.href,gallerySha256:hash(pageBytes),chromium:browser.version(),captures:captures.map(({theme,key,data})=>({theme,key,sha256:hash(data)}))},null,2))
}finally{await browser.close()}
