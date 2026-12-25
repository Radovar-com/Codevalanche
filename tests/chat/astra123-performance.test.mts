import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFile, mkdir, writeFile, mkdtemp, symlink, rm } from "node:fs/promises"
import path from "node:path"
import test, { after } from "node:test"
import { tmpdir } from "node:os"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { pathToFileURL } from "node:url"

// An opt-in performance comparison requires a reviewed, independently pinned revision.
const BASE = process.env.ASTRA123_PERFORMANCE_BASE
assert.ok(BASE && /^[0-9a-f]{40}$/u.test(BASE), "Set ASTRA123_PERFORMANCE_BASE to the reviewed comparison commit")
const ROOT = path.resolve(import.meta.dirname, "../..")
const ownedBaseline = process.env.ASTRA123_BASELINE_ROOT ? null : await mkdtemp(path.join(tmpdir(), "astra123-performance-"))
const baselineRoot = process.env.ASTRA123_BASELINE_ROOT ?? path.join(ownedBaseline!, "baseline")
if (ownedBaseline) {
  execFileSync("git",["worktree","add","--detach",baselineRoot,BASE],{cwd:ROOT,stdio:"ignore"})
  await symlink(path.join(ROOT,"node_modules"),path.join(baselineRoot,"node_modules"),process.platform==="win32"?"junction":"dir")
  after(async()=>{execFileSync("git",["worktree","remove","--force",baselineRoot],{cwd:ROOT,stdio:"ignore"});await rm(ownedBaseline,{recursive:true,force:true})})
}
const EVENTS = 12
const PRELUDE = `globalThis.__stats={renders:{},profiles:[]};globalThis.__count=false;
function walk(fiber){for(let child=fiber.child;child;child=child.sibling){const previous=child.alternate;if((previous===null||(child.flags&1)===1)&&[0,1,11,15].includes(child.tag)){const type=child.type;const name=typeof type==='function'?type.displayName||type.name:type?.render?.name||type?.type?.name;const label=name||'<anonymous>';globalThis.__stats.renders[label]=(globalThis.__stats.renders[label]||0)+1;}if(previous===null||child.child!==previous.child)walk(child);}}
globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__={supportsFiber:true,renderers:new Map(),inject(){return 1;},checkDCE(){},onCommitFiberUnmount(){},onPostCommitFiberRoot(){},onScheduleFiberRoot(){},setStrictMode(){},onCommitFiberRoot(_id,root){if(globalThis.__count){const find=f=>{if(f.tag===12&&f.memoizedProps?.id==='whole-chat')walk(f);else{for(let c=f.child;c;c=c.sibling)find(c);}};find(root.current);}}};`

async function bundle(repo: string, hashes: Record<string,string> = {}): Promise<string> {
  for(const file of ["lib/localization/texts/en/studio.json","lib/localization/texts/en/projects.json","package-lock.json"])hashes[file]=createHash("sha256").update(await readFile(path.join(repo,file))).digest("hex")
  const copy = JSON.stringify((await import(pathToFileURL(path.join(repo,"lib/localization/codevalancheEnglishTexts.ts")).href)).CODEVALANCHE_ENGLISH_TEXTS)
  const translator = `const COPY=${copy};function t(key,values){let text=COPY[key];if(text&&typeof text==='object')text=text[new Intl.PluralRules('en').select(Number(values?.count))]??text.other;if(typeof text!=='string')return key;for(const[k,v]of Object.entries(values??{}))text=text.split('{'+k+'}').join(String(v));return text;}const translator={locale:'en',formattingLocale:'en-US',pseudo:false,t,has:key=>COPY[key]!==undefined};`
  const stubs: Record<string,string> = {
    "next/navigation": `const router={push(){},refresh(){}};export const useRouter=()=>router;export const usePathname=()=>'/studio';export const useSearchParams=()=>new URLSearchParams();`,
    "next/link": `import React from 'react';export default props=>React.createElement('a',props);`,
    "next/dynamic": `import React from 'react';export default function dynamic(load){const Lazy=React.lazy(async()=>{const component=await load();return {default:component.default??component};});return function Dynamic(props){return React.createElement(React.Suspense,{fallback:null},React.createElement(Lazy,props));}}`,
    "@/lib/localization/codevalancheStudioLocalization": `${translator}export const translateCodevalancheStudio=t;export const useCodevalancheStudioTranslator=()=>t;export const useCodevalancheStudioLocalization=()=>({translator,t});export const readCodevalancheStudioFormattingLocale=()=>translator.formattingLocale;export const formatCodevalancheStudioNumber=value=>String(value);export const formatCodevalancheStudioDateTime=value=>new Date(value).toISOString();export const translateCodevalancheStudioMessage=message=>typeof message==='string'?message:t(message.key,message.values);export const translateCodevalancheStudioDisplayMessage=message=>typeof message==='string'?message:message?.sentence??t(message.key,message.values);export const createCodevalancheStudioMessage=(key,values)=>({key,values});export const isCodevalancheStudioMessage=value=>value&&typeof value==='object'&&'key'in value;export const isCodevalancheStudioFailureDisplay=value=>value&&typeof value==='object'&&'sentence'in value;`,
    "@/lib/localization/codevalancheLocalizationRuntime": `${translator}export const useCodevalancheLocalization=()=>({translator,loaded:true});export const readCodevalancheLocalizationSnapshot=()=>({translator,loaded:true});export const getCodevalancheLocalizationSnapshot=readCodevalancheLocalizationSnapshot;export const getCodevalancheLocalizationServerSnapshot=readCodevalancheLocalizationSnapshot;export const useCodevalancheTextDirection=()=>'ltr';`,
  }
  const result = await build({ stdin: { contents: await readFile(path.join(ROOT,"tests/chat/helpers/astra123-performance-entry.tsx"),"utf8"), resolveDir:repo, sourcefile:"astra123-performance-entry.tsx",loader:"tsx" },
    bundle: true, charset: "utf8",write:false,minifyWhitespace:true,minifySyntax:true,platform:"browser",format:"iife",jsx:"automatic",define:{"process.env.NODE_ENV":'"development"'},
    tsconfig:path.join(repo,"tsconfig.json"),logLevel:"silent",plugins:[{name:"browser-boundaries",setup(build){
      build.onResolve({filter:/.*/},args=>{let spec=args.path.replace(/\.(ts|tsx)$/u,"");if(spec.startsWith(".")){const absolute=path.resolve(args.resolveDir,spec).replace(/\.(ts|tsx)$/u,"");const relative=path.relative(repo,absolute).split(path.sep).join("/");if(stubs['@/'+relative])spec='@/'+relative;}
        if(stubs[spec])return {path:spec,namespace:"boundary"};return undefined;});
      build.onLoad({filter:/\.css$/},()=>({contents:"",loader:"js"}));
      build.onLoad({filter:/\.[cm]?[tj]sx?$/},async args=>{
        const relative=path.relative(repo,args.path).split(path.sep).join("/")
        if(relative.startsWith("../")||relative.startsWith("node_modules/")||args.namespace!=="file")return undefined
        const contents=await readFile(args.path,"utf8")
        hashes[relative]=createHash("sha256").update(contents).digest("hex")
        const loader=args.path.endsWith("tsx")?"tsx":args.path.endsWith("jsx")?"jsx":/\.[cm]?ts$/u.test(args.path)?"ts":"js"
        return {contents,loader,resolveDir:path.dirname(args.path)}
      });
      build.onLoad({filter:/.*/,namespace:"boundary"},args=>({contents:stubs[args.path],loader:"js",resolveDir:repo}));
    }}] })
  return PRELUDE+result.outputFiles[0]!.text
}

type Sample = { messages:number;events:number;renders:Record<string,number>;profiles:Array<{id:string;actualDuration:number}>;chromium:string;heapBytes:number;domElements:number;textHash:string;markupHash:string;text:string;markup:string }
async function sample(source:string,messages:number):Promise<Sample>{
  const browser=await chromium.launch({headless:true,args:["--disable-gpu"]})
  try {
    const page=await browser.newPage({reducedMotion:"reduce"})
    const errors:string[]=[]
    page.on("pageerror",error=>errors.push(error.stack??error.message))
    await page.route("**/*",async route=>{const url=new URL(route.request().url());
      if(url.pathname==="/fixture")return route.fulfill({contentType:"text/html",body:'<div id="root" style="padding-top:2000px"></div>'});
      if(url.pathname.includes("connected-services"))return route.fulfill({json:{ok:true,actions:[],available:[]}});
      return route.fulfill({status:200,json:{ok:true,available:false,settings:{},voice:{},data:{}}});})
    await page.goto("http://fixture.local/fixture")
    await page.evaluate(config=>{(globalThis as any).__config=config},{messages})
    await page.addScriptTag({content:source})
    await page.waitForSelector('[data-message-id="live-answer"]',{state:"attached",timeout:5000}).catch(async error=>{throw new Error(JSON.stringify({errors,body:await page.locator("body").innerText()}),{cause:error})})
    await page.waitForTimeout(300)
    await page.waitForSelector('[data-testid="codevalanche-companion-pet"]',{state:"attached",timeout:5000})
    await page.waitForSelector('[data-testid="codevalanche-companion-speech"]',{state:"detached",timeout:6000})
    await page.waitForTimeout(100)
    assert.deepEqual(errors,[],"full chat renders without runtime errors")
    assert.equal(await page.locator('[data-testid="studio-chat-message-user"], [data-testid="studio-chat-message-assistant"]').count(),40)
    assert.equal(await page.locator('[data-collapsed-turn-id]').count(),messages-40)
    const cdp=await page.context().newCDPSession(page)
    await cdp.send("HeapProfiler.collectGarbage")
    const data=await page.evaluate(async count=>{const g=globalThis as any;g.__stats={renders:{},profiles:[]};g.__count=true;
      for(let index=0;index<count;index++){g.__driver.delta(index);await new Promise(resolve=>setTimeout(resolve,0));}
      let previous=-1,stable=0;
      for(let frame=0;frame<20&&stable<2;frame++){await new Promise(resolve=>requestAnimationFrame(resolve));const current=g.__stats.profiles.length;stable=current===previous?stable+1:0;previous=current;}
      if(stable<2)throw new Error("Profiler did not settle after the final event");
      g.__count=false;
      return {...g.__stats,domElements:document.querySelectorAll('*').length,text:document.body.innerText,markup:document.getElementById('root')!.innerHTML};},EVENTS)
    assert.deepEqual(errors,[],"streamed events keep full chat healthy")
    assert.match(await page.locator('[data-message-id="live-answer"]').innerText(),/delta 11/)
    await cdp.send("HeapProfiler.collectGarbage")
    const heap=await cdp.send("Runtime.getHeapUsage")
    assert.ok(data.profiles.length >= EVENTS,"Profiler retains synchronous and deferred update commits")
    assert.ok(data.profiles.every((profile: { id: string }) => profile.id === "whole-chat"),"the whole chat is the measured Profiler root")
    return {messages,events:EVENTS,renders:data.renders,profiles:data.profiles,chromium:browser.version(),heapBytes:heap.usedSize,domElements:data.domElements,
      text:data.text,textHash:createHash("sha256").update(data.text).digest("hex"),markup:canonicalMarkup(data.markup),markupHash:createHash("sha256").update(canonicalMarkup(data.markup)).digest("hex")}
  }finally{await browser.close()}
}

function canonicalMarkup(markup:string){const ids=new Map<string,string>();return markup.replace(/«[^»]*»/gu,value=>{let id=ids.get(value);if(!id){id=`REACT_ID_${ids.size}`;ids.set(value,id)}return id})}
function firstDifference(before:string,after:string){let index=0;while(index<Math.min(before.length,after.length)&&before[index]===after[index])index++;return {index,before:before.slice(Math.max(0,index-80),index+160),after:after.slice(Math.max(0,index-80),index+160)}}

test("ASTRA-123 full chat: Profiler observes at least 3x fewer performed component renders per stream event",{timeout:600_000},async t=>{
  assert.ok(baselineRoot,"ASTRA123_BASELINE_ROOT must name a detached checkout of the pinned baseline")
  assert.equal(execFileSync("git",["rev-parse","HEAD"],{cwd:baselineRoot,encoding:"utf8"}).trim(),BASE)
  execFileSync("git",["diff","--quiet",BASE],{cwd:baselineRoot,stdio:"pipe"})
  const sourceHashes:Record<string,Record<string,string>>={before:{},after:{}}
  const harnessFiles=["tests/chat/astra123-performance.test.mts","tests/chat/helpers/astra123-performance-entry.tsx"]
  const harnessHashes=Object.fromEntries(await Promise.all(harnessFiles.map(async file=>[file,createHash("sha256").update(await readFile(path.join(ROOT,file))).digest("hex")])))
  const beforeSource=await bundle(baselineRoot!,sourceHashes.before!);const sources={before:beforeSource,after:await bundle(ROOT,sourceHashes.after!)}
  const results:Record<string,Sample[]>={before:[],after:[]}
  for(const size of (process.env.ASTRA123_PERF_QUICK ? [100] : [100,1000,10000]))for(const phase of ["before","after"]){
    for(let run=0;run<(process.env.ASTRA123_PERF_QUICK ? 1 : 3);run++){results[phase]!.push(await sample(sources[phase as "before"|"after"],size));t.diagnostic(`${phase} ${size} sample${run+1} captured`)}
  }
  const median=(xs:number[])=>xs.sort((a,b)=>a-b)[Math.floor(xs.length/2)]!
  const comparison=(process.env.ASTRA123_PERF_QUICK ? [100] : [100,1000,10000]).map(messages=>{
    const before=results.before!.filter(x=>x.messages===messages),after=results.after!.filter(x=>x.messages===messages)
    const renders=(s:Sample)=>Object.values(s.renders).reduce((sum,n)=>sum+n,0)/s.events
    for(const b of before)for(const a of after){assert.equal(a.textHash,b.textHash,"all chat text preserved: "+JSON.stringify(firstDifference(b.text,a.text)));assert.equal(a.domElements,b.domElements,"DOM shape preserved");assert.equal(a.markupHash,b.markupHash,"all markup/ARIA/styles preserved: "+JSON.stringify(firstDifference(b.markup,a.markup)));}
    return {messages,beforeRendersPerEvent:median(before.map(renders)),afterRendersPerEvent:median(after.map(renders)),ratio:median(before.map(renders))/median(after.map(renders)),beforeHeapBytes:median(before.map(x=>x.heapBytes)),afterHeapBytes:median(after.map(x=>x.heapBytes))}
  })
  for(const[phase,repo]of [["before",baselineRoot!],["after",ROOT]])for(const[file,expected]of Object.entries(sourceHashes[phase!]!))assert.equal(createHash("sha256").update(await readFile(path.join(repo!,file))).digest("hex"),expected,`${phase} source changed while measuring: ${file}`)
  for(const[file,expected]of Object.entries(harnessHashes))assert.equal(createHash("sha256").update(await readFile(path.join(ROOT,file))).digest("hex"),expected,`harness changed while measuring: ${file}`)
  execFileSync("git",["diff","--quiet",BASE],{cwd:baselineRoot,stdio:"pipe"})
  await mkdir(path.join(ROOT,"audit/ASTRA-123"),{recursive:true})
  await writeFile(path.join(ROOT,"audit/ASTRA-123/performance.json"),JSON.stringify({baseline:BASE,node:process.version,scope:"Complete CodevalancheStudioChatPanel with real transcript, composer and lazy live timeline; mocked router, localization and HTTP/native environment responses; no provider execution",method:"Root React.Profiler commits/durations plus performed function fibers during stream updates and their deferred work until Profiler settles for two consecutive animation frames; Chromium retained JS heap after GC; three fresh browsers per phase/size; reduced-motion browser preference; real companion mounted and its initial speech expired before measurement; complete text and markup equality with bijective React ID renaming",quickProbe:Boolean(process.env.ASTRA123_PERF_QUICK),harnessHashes,sourceHashes,bundleHashes:Object.fromEntries(Object.entries(sources).map(([k,v])=>[k,createHash('sha256').update(v).digest('hex')])),comparison,results:Object.fromEntries(Object.entries(results).map(([k,v])=>[k,v.map(({text: _text,markup: _markup,...sample})=>sample)]))},null,2)+"\n")
  t.diagnostic(JSON.stringify(comparison))
  for(const row of comparison)assert.ok(row.ratio>=3,`${row.messages}: ${row.ratio.toFixed(2)}x < 3x`)
  if(process.env.ASTRA123_PERF_QUICK)return
  const large=comparison.find(x=>x.messages===10000)!
  assert.ok(large.afterHeapBytes<=large.beforeHeapBytes,"retained JS heap at10000messages does not grow")
})

// "ASTRA-123 recipe context ... latest committed save handler" guarded the message's
// "Save as recipe" button, removed at Maintainer's request on 10 Nov 2026.
