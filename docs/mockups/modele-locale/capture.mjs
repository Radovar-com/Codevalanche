// Astra 91: PNG captures of the mockup pages, plus the screen rules checked on
// each page (no disabled controls, no accordions, no horizontal overflow, no
// outside requests) and an axe WCAG 2.1 AA pass. Served from file://.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
import AxeBuilder from '@axe-core/playwright';
const here=path.dirname(fileURLToPath(import.meta.url));
const output=path.join(here,'../../../audit/ASTRA-91/macheta');
await fs.mkdir(output,{recursive:true});
const manifest=JSON.parse(await fs.readFile(path.join(here,'manifest.json')));
const browser=await chromium.launch({headless:true});
const report={viewport:{width:1280,height:900},pages:[],screenshots:[]};
try {
 for(const file of manifest.pages){
  const context=await browser.newContext({viewport:report.viewport,reducedMotion:'reduce'});
  const page=await context.newPage();
  const requests=[];const errors=[];
  page.on('request',r=>{if(!r.url().startsWith('file://'))requests.push(r.url())});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(pathToFileURL(path.join(here,file)).href);
  const checks=await page.evaluate(()=>({
   overflow:document.documentElement.scrollWidth>innerWidth,
   disabledOrAccordion:document.querySelectorAll('[disabled],[aria-disabled="true"],details,summary').length,
   missingFragments:[...document.querySelectorAll('a[href^="#"]')].map(a=>a.hash.slice(1)).filter(id=>!document.getElementById(id)),
   primaryPerRow:[...document.querySelectorAll('.model-row')].map(row=>row.querySelectorAll('.action a').length).filter(n=>n>1).length,
  }));
  if(checks.overflow||checks.disabledOrAccordion||checks.missingFragments.length||checks.primaryPerRow||errors.length||requests.length)throw Error(file+' '+JSON.stringify({checks,errors,requests}));
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
  const entry={file,...checks,accessibilityViolations:axe.violations.map(x=>({id:x.id,impact:x.impact,nodes:x.nodes.map(n=>n.target)}))};
  for(const scene of ['my','discover','empty','advanced']){
   const shot=file.replace('.html','')+'-'+scene+'.png';
   await page.locator(`section[aria-labelledby="${scene}"]`).screenshot({path:path.join(output,shot)});
   const bytes=await fs.readFile(path.join(output,shot));report.screenshots.push({file:shot,sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  report.pages.push(entry);await context.close();
 }
} finally {await browser.close();await fs.writeFile(path.join(output,'verificari.json'),JSON.stringify(report,null,2)+'\n');}
const violations=report.pages.flatMap(p=>p.accessibilityViolations);
console.log(`${report.pages.length} pages, ${report.screenshots.length} screenshots, ${violations.length} accessibility findings`);
if(violations.length)process.exitCode=1;
