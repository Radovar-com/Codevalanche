import { mount } from './harness.mts'
import { CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
const cleanups:Array<()=>Promise<void>>=[]
const page=await mount({after:fn=>cleanups.push(fn)},'app/studio/_components/CodevalancheStudioBrowserLocalServersHome.tsx','CodevalancheStudioBrowserLocalServersHome','{workspaceId:"one",previewSession:null,onOpenUrl:()=>{},onOpenPreviewTab:()=>{}}',{
 '@/lib/ui/browserTimer':'exports.startVisibleCompletionScheduledBrowserPoll=fn=>{window.scan=fn;void fn();return ()=>{}}',
 './CodevalancheStudioBrowserPanelModel':'exports.isCodevalancheStudioHttpBrowserUrl=u=>/^https?:/.test(u)',
 './codevalancheStudioWorkspacePreviewRefresh':'exports.requestCodevalancheStudioWorkspacePreviewRefresh=()=>{}',
 '@/lib/localization/codevalancheStudioLocalization.ts':CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
})
const phase=process.env.ASTRA77_BASELINE==='1'?'before':'after'
await page.route('**/api/codevalanche-desktop/local-servers**',r=>r.fulfill({json:{ok:true,servers:[{id:'s',displayName:'Aplicația mea',command:'npm dev',ports:[3001],addresses:[{host:'localhost',port:3001,url:'http://localhost:3001/'}]}],launchServers:[]}}))
await page.evaluate(()=>(window as any).scan())
await page.screenshot({path:`audit/astra77/servers-ready-${phase}.png`})
await page.route('**/api/codevalanche-desktop/local-servers**',r=>r.fulfill({json:{ok:false},status:500}))
await page.evaluate(()=>(window as any).scan())
await page.screenshot({path:`audit/astra77/servers-error-${phase}.png`})
for(const cleanup of cleanups)await cleanup()
