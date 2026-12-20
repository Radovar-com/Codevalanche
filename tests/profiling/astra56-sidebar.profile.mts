import fs from 'node:fs/promises'
import {chromium} from '@playwright/test'
import {buildAstra56ProductionHarness,startAstra56ProductionHarness} from '../_helpers/astra56ProductionHarness.mts'
const dir=process.env.ASTRA56_REUSE_BUILD==='1'?'scratchpad/astra56-production':await buildAstra56ProductionHarness(),port=3156
const server=await startAstra56ProductionHarness(dir,port)
const browser=await chromium.launch({headless:true})
const samples:any[]=[]
try {
for(const count of (process.env.ASTRA56_COUNTS||'50,500,5000').split(',').map(Number)) for(let repeat=0;repeat<Number(process.env.ASTRA56_REPEATS||3);repeat++) {
  const page=await browser.newPage({viewport:{width:1100,height:800}}),errors:string[]=[]
  page.on('pageerror',e=>errors.push(e.message))
  try {
  await page.addInitScript((count)=>{
    const expansion=Object.fromEntries(Array.from({length:20},(_,i)=>['folder-'+i,true]));
    localStorage.setItem('codevalanche-studio:sidebar-organizer',JSON.stringify({version:1,segment:'group',projectView:'by-project',sortKey:'updated',groups:Array.from({length:20},(_,i)=>({id:'group-'+i,name:'Folder '+i,color:'gray',conversationKeys:Array.from({length:count},(_,j)=>j).filter(j=>j%20===i).map(j=>'folder-'+i+':chat-'+j)})),collapsedGroupIds:[],projectsSectionCollapsed:false,tasksSectionCollapsed:true,tasksHomeWorkspaceId:null,projectExpansion:expansion}));
  },count)
  await page.goto(`http://127.0.0.1:${port}?count=${count}`)
  await page.waitForFunction(()=>window.__ready===true)
  await page.waitForSelector('[data-codevalanche-sidebar-row="chat-0"]',{timeout:Number(process.env.ASTRA56_TIMEOUT||30000)})
  await page.waitForFunction(count=>Array.from(document.querySelectorAll('[data-testid^="sidebar-group-group-"]')).reduce((n,g)=>n+Number(g.querySelector('[data-total-rows]')?.getAttribute('data-total-rows')??g.querySelectorAll('[data-codevalanche-sidebar-row]').length),0)===count,count)
  const displayMs=await page.evaluate(()=>performance.now())
  const cdp=await page.context().newCDPSession(page);await cdp.send('Performance.enable');await cdp.send('HeapProfiler.collectGarbage')
  const metrics=Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.filter(m=>['JSHeapUsedSize','Nodes','JSEventListeners'].includes(m.name)).map(m=>[m.name,m.value]))
  const scroll=await page.evaluate(async()=>{const node=document.querySelector('[data-sidebar-reorder-scope]') as HTMLElement;const times:number[]=[];let previous=performance.now(),start=previous;await new Promise<void>(resolve=>{function frame(now:number){times.push(now-previous);previous=now;node.scrollTop=Math.min(node.scrollHeight-node.clientHeight,1200)*Math.min(1,(now-start)/1200);if(now-start<1200)requestAnimationFrame(frame);else resolve()}requestAnimationFrame(frame)});return {frames:times.length,dropped:times.reduce((n,ms)=>n+Math.max(0,Math.round(ms/(1000/60))-1),0),maxFrameMs:Math.max(...times)}})
  await page.getByRole('button',{name:'Search',exact:true}).click()
  const input=page.getByRole('searchbox',{name:'Search chats across projects'})
  const started=performance.now();await input.fill('Conversation 4999')
  const inputMs=performance.now()-started
  await page.waitForFunction(()=>document.querySelector('[data-testid="sidebar-search-results"]')?.textContent?.includes('Conversation 4999') || document.querySelector('[data-testid="sidebar-search-results"]')?.textContent?.includes('No'))
  const searchMs=performance.now()-started
  samples.push({count,repeat,displayMs,scroll,metrics,inputMs,searchMs,errors})
  } catch(error) {samples.push({count,repeat,failed:String(error),errors})}
  await fs.writeFile(process.env.ASTRA56_OUTPUT||'audit/ASTRA-56-before.json',JSON.stringify({build:'Next production --webpack; real sidebar; synthetic account/native boundaries',revision:process.env.ASTRA56_REVISION||'working-tree',scrollProtocol:'1200 CSS px in 1200 ms; same gesture at each size',browser:browser.version(),samples},null,2)+'\n');console.log('sample',count,repeat,JSON.stringify(samples.at(-1)))
  await page.close()
}
const output=process.env.ASTRA56_OUTPUT||'audit/ASTRA-56-before.json'
await fs.writeFile(output,JSON.stringify({build:'Next production --webpack; real ConversationSidebar, search, rows, menus; synthetic transport; isolated account/native hooks',revision:process.env.ASTRA56_REVISION||'working-tree',scrollProtocol:'1200 CSS px in 1200 ms; same gesture at each size',browser:browser.version(),samples},null,2)+'\n')
console.log(JSON.stringify(samples))
} finally {await browser.close();server.kill()}
