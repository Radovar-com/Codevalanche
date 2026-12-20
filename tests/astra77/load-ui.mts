import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
const require=createRequire(import.meta.url)
const root=path.resolve(import.meta.dirname,'../..')
const cache=new Map<string,any>()
function load(file:string):any{
 if(cache.has(file))return cache.get(file)
 // A JSON import (`import policy from "./policy.json" with { type: "json" }`) is data, not a module to transpile.
 if(file.endsWith('.json')){const data=JSON.parse(fs.readFileSync(file,'utf8'));cache.set(file,data);return data}
 const mod={exports:{}};cache.set(file,mod.exports)
 try{
  const code=ts.transpileModule(fs.readFileSync(file,'utf8'),{fileName:file,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText
  const localRequire=(id:string)=>{
   if(!id.startsWith('@/')&&!id.startsWith('.'))return require(id)
   const base=id.startsWith('@/')?path.join(root,id.slice(2)):path.resolve(path.dirname(file),id)
   const resolved=[base,base+'.ts',base+'.tsx',path.join(base,'index.ts')].find(f=>fs.existsSync(f)&&fs.statSync(f).isFile())
   if(!resolved)throw new Error('Unresolved UI module '+id)
   return load(resolved)
  }
  new Function('require','module','exports',code)(localRequire,mod,mod.exports)
 }catch(error){
  // A module that failed to load must not stay cached half-built: the next caller would get it empty and pass.
  cache.delete(file);throw error
 }
 cache.set(file,mod.exports);return mod.exports
}
export function loadScreenStates(){return load(path.join(root,'components/ui/screen-states.tsx'))}
export async function screenStateBrowserModules(){
 const compile=(f:string)=>ts.transpileModule(fs.readFileSync(path.join(root,f),'utf8'),{fileName:f,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText
 return {
  '@/components/ui/screen-states':compile('components/ui/screen-states.tsx'),
  '@/components/ui/skeleton':compile('components/ui/skeleton.tsx'),
  '@/lib/utils':'exports.cn=(...values)=>values.filter(Boolean).join(" ");',
 }
}
