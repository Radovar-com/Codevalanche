import fs from 'node:fs'
import path from 'node:path'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import ts from 'typescript'
import { componentFiles, scanSource } from './check.mjs'

export function category(prop) {
 if(/(?:color|background|fill|stroke)$/.test(prop) || /^(?:background|background-image)$/.test(prop))return 'color'
 if(/^(?:padding|margin|gap|row-gap|column-gap|inset|top|right|bottom|left|width|height|min-width|max-width|min-height|max-height|flex-basis)/.test(prop))return 'spacing-size'
 if(/radius/.test(prop))return 'radius'
 if(/shadow/.test(prop))return 'shadow'
 if(/^(?:font-size|line-height|letter-spacing)$/.test(prop))return 'text'
 if(/(?:animation|transition)(?:-duration|-delay)?$/.test(prop))return 'duration'
 if(prop==='z-index')return 'z-index'
 return null
}
const output=process.argv[2]??'audit/ASTRA-111/inventory-current.json'
const files=componentFiles(),findings=files.flatMap(p=>scanSource(p,fs.readFileSync(p,'utf8')))
const source=[]
for(const file of files) {
 const s=fs.readFileSync(file,'utf8'),ast=ts.createSourceFile(file,s,ts.ScriptTarget.Latest,true,/\.[jt]sx$/.test(file)?ts.ScriptKind.TSX:ts.ScriptKind.TS)
 const add=(kind,value,n,property)=>source.push({category:kind,value,path:file,line:ast.getLineAndCharacterOfPosition(n.getStart(ast)).line+1,...(property?{property}:{})})
 const visit=n=>{
  if(ts.isStringLiteralLike(n)) {
   for(const value of n.text.split(/\s+/)) {
    const c=/^(?:[\w[\]=():-]+:)?(?:(?:p[xysetblr]?|m[xysetblr]?|gap(?:-[xy])?|space-[xy]|w|h|size|min-w|max-w|min-h|max-h|basis|inset(?:-[xy])?|top|bottom|left|right|start|end)-)/.test(value)?'spacing-size':/(?:^|:)rounded(?:-|$)/.test(value)?'radius':/(?:^|:)(?:shadow|drop-shadow)(?:-|$)/.test(value)?'shadow':/(?:^|:)(?:text-(?:platform-|xs|sm|base|lg|xl|[2-9]xl|\[(?:[\d.]|length:))|leading-|tracking-)/.test(value)?'text':/(?:^|:)(?:duration-|delay-|animate-)/.test(value)?'duration':/(?:^|:)z-/.test(value)?'z-index':/(?:^|:)(?:bg-|text-|border-|fill-|stroke-|ring-)/.test(value)?'color':null
    if(c)add(c,value,n)
   }
  }
  if(ts.isJsxAttribute(n) && n.name.getText(ast)==='style') {
   const walk=v=>{if(ts.isPropertyAssignment(v)){const p=v.name.getText(ast).replace(/["']/g,'').replace(/[A-Z]/g,c=>'-'+c.toLowerCase()),c=category(p);if(c)add(c,v.initializer.getText(ast),v,p)}ts.forEachChild(v,walk)}
   walk(n)
  }
  ts.forEachChild(n,visit)
 };visit(ast)
}
const css=(await postcss([tailwind()]).process(fs.readFileSync('app/globals.css','utf8'),{from:path.resolve('app/globals.css')})).css
const tokens=[], tokenReferences=new Map();
for(const match of css.matchAll(/var\((--[\w-]+)/g))tokenReferences.set(match[1],(tokenReferences.get(match[1])??0)+1)
postcss.parse(css).walkDecls(/^--/,d=>{if(tokenReferences.has(d.prop))tokens.push({name:d.prop,value:d.value,selector:d.parent.selector??'',condition:d.parent.parent?.name?`${d.parent.parent.name} ${d.parent.parent.params??''}`:'',compiledLine:d.source.start.line,referenceCount:tokenReferences.get(d.prop)})})
const resolved=[]
if(process.env.CHROMIUM_PATH) {
 const { chromium }=await import('@playwright/test');const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
 try {for(const mode of ['light','dark']) {const page=await browser.newPage();await page.setContent(`<html class="${mode==='dark'?'dark':''}"><head></head><body><section data-studio-viewport="true"></section></body></html>`);await page.addStyleTag({content:css});const values=await page.evaluate(names=>{const read=el=>{const styles=getComputedStyle(el);return Object.fromEntries(names.map(n=>[n,styles.getPropertyValue(n).trim()]))};return {root:read(document.documentElement),studio:read(document.querySelector('section'))}},[...new Set(tokens.map(t=>t.name))]);resolved.push({mode,...values});await page.close()}}finally{await browser.close()}
}
const compiled=[];postcss.parse(css).walkDecls(d=>{if(d.prop.startsWith('--'))return;const c=category(d.prop);if(c)compiled.push({category:c,value:d.value,property:d.prop,selector:d.parent.selector??d.parent.name??'',line:d.source.start.line})})
function group(rows){const m=new Map();for(const x of rows){const k=JSON.stringify([x.category,x.value]);const g=m.get(k)??{category:x.category,value:x.value,count:0,locations:[]};g.count++;g.locations.push(x);m.set(k,g)}return [...m.values()].sort((a,b)=>a.category.localeCompare(b.category)||b.count-a.count||a.value.localeCompare(b.value))}
const colors=[...new Set(findings.filter(x=>x.rule==='hex').map(x=>x.value.toLowerCase()))].filter(x=>/^#[0-9a-f]{6}$/.test(x))
const almost=[]
for(let i=0;i<colors.length;i++)for(let j=i+1;j<colors.length;j++){const a=colors[i].slice(1).match(/../g).map(x=>parseInt(x,16)),b=colors[j].slice(1).match(/../g).map(x=>parseInt(x,16));const delta=Math.max(...a.map((x,k)=>Math.abs(x-b[k])));if(delta<=8)almost.push({category:'color',a:colors[i],b:colors[j],maxChannelDelta:delta,decision:'review only; no rounding'})}
const pixels=[...new Set(compiled.filter(x=>/^\d+(?:\.\d+)?px$/.test(x.value)).map(x=>parseFloat(x.value)))].sort((a,b)=>a-b)
for(let i=0;i<pixels.length;i++)for(let j=i+1;j<pixels.length&&pixels[j]-pixels[i]<=1;j++)almost.push({category:'measurement',a:`${pixels[i]}px`,b:`${pixels[j]}px`,decision:'review only; different roles can require distinct values'})
const report={schemaVersion:1,scope:files,method:'AST executable string utilities and inline property expressions, excluding comments/JSX prose; compiled Tailwind + imported CSS declaration counts separately (not runtime DOM frequency). Conditional/unreachable branches remain potential uses, not confirmed screen visits.',summary:{componentFiles:files.length,hex:findings.filter(x=>x.rule==='hex').length,arbitrary:findings.filter(x=>x.rule==='arbitrary').length,inlineStyle:findings.filter(x=>x.rule==='inline-style').length,inlineStyleFiles:new Set(findings.filter(x=>x.rule==='inline-style').map(x=>x.path)).size,sourceOccurrences:source.length,compiledDeclarations:compiled.length},source:group(source),literalColors:group(findings.filter(f=>f.rule==='hex').map(f=>({...f,category:'color-literal',value:f.value.toLowerCase()}))),compiled:group(compiled),almostDuplicates:almost,tokenDefinitions:tokens,resolvedDefaultThemes:resolved,findings}
fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report.summary));console.log(output)
