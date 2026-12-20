import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
import AxeBuilder from '@axe-core/playwright';
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../../..');
const output=path.join(root,'audit/astra-65/screenshots');
await fs.mkdir(output,{recursive:true});
const manifest=JSON.parse(await fs.readFile(path.join(here,'manifest.json')));
const browser=await chromium.launch({headless:true});
const report={viewport:{width:1440,height:1000},browser:browser.version(),pages:[],screenshots:[]};
try {
 for(const file of manifest.pages){
  const context=await browser.newContext({viewport:report.viewport,reducedMotion:'reduce'});
  const page=await context.newPage();
  const requests=[];const errors=[];
  page.on('request',r=>{if(!r.url().startsWith('http://localhost:8765/'))requests.push(r.url())});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://localhost:8765/'+file);
  const checks=await page.evaluate(()=>({
   lang:document.documentElement.lang,dir:document.documentElement.dir,
   overflow:document.documentElement.scrollWidth>innerWidth,
   disabled:document.querySelectorAll('[disabled],[aria-disabled="true"],details').length,
   missingFragments:[...document.querySelectorAll('a[href^="#"]')].map(a=>a.hash.slice(1)).filter(id=>!document.getElementById(id)),
   inputs:[...document.querySelectorAll('input')].map(n=>({type:n.type,value:n.value})),
   rowWrapping:[...document.querySelectorAll('.service-row')].filter(row=>row.getBoundingClientRect().height>84).length,
  }));
  if(checks.overflow||checks.disabled||checks.missingFragments.length||checks.rowWrapping||errors.length||requests.length||checks.inputs.some(x=>x.type!=='password'||x.value))throw Error(file+' '+JSON.stringify({checks,errors,requests}));
  const entry={file,...checks,externalRequests:requests.length,pageErrors:errors.length};
  if(/^(en|ro|ar)-/.test(file)){
   const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
   entry.accessibilityViolations=axe.violations.map(x=>({id:x.id,impact:x.impact,nodes:x.nodes.map(n=>n.target)}));
   for(const [name,selector] of [['all',null],['settings','section[aria-labelledby="settings"]'],['chat','section[aria-labelledby="chat"]']]){
    const shot=file.replace('.html','')+'-'+name+'.png';
    if(selector)await page.locator(selector).screenshot({path:path.join(output,shot)});
    else await page.screenshot({path:path.join(output,shot),fullPage:true});
    const bytes=await fs.readFile(path.join(output,shot));report.screenshots.push({file:shot,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length});
   }
  }
  report.pages.push(entry);await context.close();
 }
} finally {await browser.close();await fs.writeFile(path.join(root,'audit/astra-65/evidence/visual-checks.json'),JSON.stringify(report,null,2)+'\n');}
if(report.pages.some(p=>p.accessibilityViolations?.length))throw Error('See visual-checks.json: accessibility findings');
console.log(`${report.pages.length} pages checked; ${report.screenshots.length} screenshots; no external requests or accessibility violations on en/ro/ar.`);
