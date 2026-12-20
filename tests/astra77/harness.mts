import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { chromium, type Page } from '@playwright/test'
const require = createRequire(import.meta.url)
const root = process.cwd()
export async function mount(t: { after: (fn: () => Promise<void>) => void }, file: string, name: string, props: string, stubs: Record<string,string> = {}, clock = false): Promise<Page> {
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:1000,height:720}})
  const errors:string[]=[]
  page.on('pageerror', e=>errors.push(e.message))
  t.after(async()=>{ if(errors.length) throw new Error(errors.join('\n')) })
  await page.route('http://fixture.test/**',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}))
  await page.goto('http://fixture.test/')
  const modules:Record<string,string>={...stubs}
  for(const [id,pkg,file] of [['react','react','react.development.js'],['react/jsx-runtime','react','react-jsx-runtime.development.js'],['react-dom','react-dom','react-dom.development.js'],['react-dom/client','react-dom','react-dom-client.development.js'],['scheduler','scheduler','scheduler.development.js']]) modules[id]=await fs.readFile(path.join(path.dirname(require.resolve(pkg+'/package.json')),'cjs',file),'utf8')
  modules['@/lib/utils']='exports.cn=(...v)=>v.filter(Boolean).join(" ")'
  modules['@/components/ui/button']='exports.Button=({variant,size,...p})=>require("react").createElement("button",p)'
  const translation='const t=k=>k; exports.translateCodevalancheStudio=t; exports.useCodevalancheStudioLocalization=()=>({t});'
  modules['@/lib/localization/codevalancheStudioLocalization.ts']??=translation
  modules['@/lib/localization/codevalancheStudioLocalization']??=translation
  async function collect(file:string):Promise<string>{
    const id='@/'+file.replace(/\.(tsx?|mts)$/,'')
    if(modules[id])return id
    modules[id]=''
    const source=process.env.ASTRA77_BASELINE==='1'&&file.startsWith('app/')?execFileSync('git',['show','origin/main:'+file],{encoding:'utf8'}):await fs.readFile(path.join(root,file),'utf8')
    // 28 Nov 2026 (Ș3): the icon set and the model admission policy are JSON modules now; TypeScript cannot transpile those.
    let code=file.endsWith('.json')?'module.exports='+source:ts.transpileModule(source,{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText
    const matches=[...code.matchAll(/require\("([^"\n]+)"\)/g)]
    for(const match of matches){const spec=match[1];if(modules[spec]!==undefined)continue
      if(spec.startsWith('.')||spec.startsWith('@/')){
        const base=spec.startsWith('@/')?spec.slice(2):path.posix.join(path.posix.dirname(file),spec)
        let resolved='';for(const candidate of [base,base+'.ts',base+'.tsx',base+'/index.ts']){try{if((await fs.stat(path.join(root,candidate))).isFile()){resolved=candidate;break}}catch{}}
        if(!resolved)throw new Error('Unresolved '+spec+' from '+file)
        const child=await collect(resolved);code=code.split('require('+JSON.stringify(spec)+')').join('require('+JSON.stringify(child)+')')
      }else if(spec==='lucide-react'){
        modules[spec]='module.exports=new Proxy({}, {get:(_,k)=> k==="__esModule" ? true : p=>require("react").createElement("svg",{...p,"data-icon":k})})'
      }else throw new Error('Provide service stub for '+spec+' from '+file)
    }
    modules[id]=code;return id
  }
  const entry=await collect(file)
  if(clock){await page.clock.install();await page.clock.pauseAt(new Date())}
  await page.addStyleTag({content: await fs.readFile('audit/astra77/fixture.css','utf8').catch(()=> 'body{font:14px sans-serif} [hidden]{display:none} .sr-only{position:absolute;clip:rect(0,0,0,0)}')})
  await page.evaluate(({modules,entry,name,props})=>{
    (window as any).process={env:{NODE_ENV:"development"}}
    const cache:Record<string,{exports:unknown}>={}
    const req=(id:string):any=>{if(cache[id])return cache[id].exports;if(modules[id]===undefined)throw new Error('Missing '+id);const mod={exports:{}};cache[id]=mod;new Function('require','module','exports',modules[id])(req,mod,mod.exports);return mod.exports}
    const React=req('react');const component=req(entry)[name];const initial=new Function('React','return ('+props+')')(React)
    const root=req('react-dom/client').createRoot(document.getElementById('root'))
    ;(window as any).fixture={props:initial,render:(next:object)=>{Object.assign(initial,next);req("react-dom").flushSync(()=>root.render(React.createElement(component,{...initial})))}}
    ;(window as any).fixture.render({})
  },{modules,entry,name,props})
  return page
}
export async function update(page:Page, props:object){await page.evaluate(p=>(window as any).fixture.render(p),props)}
