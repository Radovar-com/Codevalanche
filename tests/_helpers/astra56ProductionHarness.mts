import fs from 'node:fs/promises'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {astra56SidebarInput} from './astra56SidebarFixture.mts'

/** Build the real sidebar with Next's production compiler; isolate account/native boundaries only. */
export async function buildAstra56ProductionHarness() {
  const root=process.cwd(), dir=path.join(root,'scratchpad/astra56-production')
  await fs.mkdir(path.join(dir,'app'),{recursive:true})
  const input=astra56SidebarInput(), aliases:Record<string,string>={}
  for(const [name,source] of Object.entries({...input.stubsBySpec,...input.stubsByModule})) {
    const file=path.join(dir,`stub-${Object.keys(aliases).length}.cjs`)
    await fs.writeFile(file,source)
    if(name.startsWith('app/')||name.startsWith('lib/')) {
      aliases[path.join(root,name)+'$']=file
      aliases[path.join(root,name)+'.ts$']=file
      aliases[path.join(root,name)+'.tsx$']=file
    } else aliases[name+'$']=file
  }
  if(process.env.ASTRA56_REVISION) {
    const changed=execFileSync('git',['diff','--name-only',process.env.ASTRA56_REVISION,'--','app/studio/_components'],{encoding:'utf8'}).trim().split('\n').filter(Boolean)
    for(const sourcePath of changed) {
      let source:string
      try {source=execFileSync('git',['show',`${process.env.ASTRA56_REVISION}:${sourcePath}`],{encoding:'utf8',stdio:['ignore','pipe','ignore']})} catch {continue}
      source=source.replace(/(from\s+|import\()(["'])(\.[^"']+)\2/g,(_,prefix,quote,spec)=>prefix+quote+'@/'+path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath),spec))+quote)
      const file=path.join(dir,`baseline-${path.basename(sourcePath)}`)
      await fs.writeFile(file,source)
      const absolute=path.join(root,sourcePath),without=absolute.replace(/\.(tsx|ts)$/,'')
      aliases[absolute+'$']=file;aliases[without+'$']=file
    }
  }
  const lines=input.entry.split('\n'), imports=lines.filter(line=>line.trim().startsWith('import ')).join('\n')
  const body=lines.filter(line=>!line.trim().startsWith('import ')).join('\n').replace("window.__fixture.mount();window.__ready=true;", "window.__fixture.mount();window.__ready=true;")
  await fs.writeFile(path.join(dir,'app/page.tsx'),`'use client';\n${imports}\nexport default function Page(){React.useEffect(()=>{${body}\n},[]);return <div id="root" style={{height:700,width:320}}/>}`)
  await fs.writeFile(path.join(dir,'app/layout.tsx'),`import '@/app/globals.css';export default function Layout({children}){return <html lang="en"><body>{children}</body></html>}`)
  await fs.writeFile(path.join(dir,'tsconfig.json'),JSON.stringify({compilerOptions:{jsx:'preserve',target:'ES2022',moduleResolution:'bundler',module:'esnext',esModuleInterop:true,baseUrl:root,paths:{'@/*':['./*']}}}))
  await fs.writeFile(path.join(dir,'package.json'),JSON.stringify({private:true}))
  await fs.writeFile(path.join(dir,'next.config.mjs'),`export default {agentRules:false,typescript:{ignoreBuildErrors:true},experimental:{externalDir:true},webpack(config){Object.assign(config.resolve.alias,${JSON.stringify(aliases)});return config}}`)
  const log=await fs.open(path.join(dir,'build.log'),'w')
  const child=spawn(process.execPath,[path.join(root,'node_modules/next/dist/bin/next'),'build',dir,'--webpack'],{env:{...process.env,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1'},stdio:['ignore',log.fd,log.fd]})
  const code=await new Promise(resolve=>child.on('exit',resolve));await log.close()
  if(code!==0) throw Error(`Production harness build failed (${code}); see scratchpad/astra56-production/build.log`)
  return dir
}
export async function startAstra56ProductionHarness(dir:string,port:number) {
  const child=spawn(process.execPath,[path.join(process.cwd(),'node_modules/next/dist/bin/next'),'start',dir,'--port',String(port)],{env:{...process.env,NODE_ENV:'production'},stdio:'ignore'})
  for(let i=0;i<150;i++){try{await fetch(`http://127.0.0.1:${port}`);return child}catch{await new Promise(r=>setTimeout(r,200))}}
  child.kill();throw Error('Production harness did not start')
}
