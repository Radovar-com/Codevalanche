import ts from 'typescript'
import { execFileSync } from 'node:child_process'
import postcss from 'postcss'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function componentFiles(root = '.') {
 const files=[]
 for (const dir of ['app','components']) {
  const walk=d=>{ for(const e of readdirSync(path.join(root,d),{withFileTypes:true})) { const p=`${d}/${e.name}`; if(e.isDirectory()) walk(p); else if(/\.[cm]?[jt]sx?$/.test(p) && (p.startsWith('components/') || p.includes('/_components/'))) files.push(p) } }
  walk(dir)
 }
 return files.sort()
}
export function scanSource(file, source) {
 const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,/\.[jt]sx$/.test(file)?ts.ScriptKind.TSX:ts.ScriptKind.TS), findings=[]
 const add=(rule,value,pos)=>{
  const line=ast.getLineAndCharacterOfPosition(pos).line+1
  const fix=rule==='hex'?'înlocuiește culoarea cu un token semantic':rule==='arbitrary'?'mută măsura într-un token cu nume după rol':'mută stilul static în CSS sau documentează valoarea calculată'
  findings.push({path:file,line,rule,value,message:`${file}:${line}: ${rule} ${JSON.stringify(value)}; ${fix}.`})
 }
 function visit(n) {
  if(ts.isJsxAttribute(n) && n.name.getText(ast)==='style') add('inline-style',n.initializer?.getText(ast) ?? '',n.getStart(ast))
  if(ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
   const value=n.text, start=n.getStart(ast)+1
   const matches=[]
   for(const m of value.matchAll(/#[\da-fA-F]{8}\b|#[\da-fA-F]{6}\b|#[\da-fA-F]{4}\b|#[\da-fA-F]{3}\b/g)) matches.push({rule:'hex',value:m[0],pos:start+m.index})
   for(const m of value.matchAll(/(?:(?:[\w-]+)-)?\[([^\]\s]+)\]/g)) {
    const candidate=m[0], body=m[1]
    let outsideTokens=body, prior
    do { prior=outsideTokens;outsideTokens=outsideTokens.replace(/var\(--[\w-]+(?:,[^()]*)?\)/g,'') } while(prior!==outsideTokens)
    const prefix=candidate.slice(0,candidate.indexOf('[')).replace(/-$/,'')
    const geometry=/^(?:-?(?:w|h|size|p[xysetblr]?|m[xysetblr]?|gap(?:-[xy])?|space-[xy]|inset(?:-[xy])?|top|bottom|left|right|start|end|translate-[xy]|min-w|max-w|min-h|max-h|basis)|z|text|leading|tracking|duration|delay|rounded(?:-[\w]+)?|ring|border(?:-[\w]+)?|shadow|grid-(?:cols|rows)|min|max)$/.test(prefix)
    const property=/^(?:padding|margin|inset)(?:-[\w]+)?:|^(?:width|height|min-width|max-width|min-height|max-height|font-size|line-height|letter-spacing|border-radius|box-shadow|text-shadow|z-index|animation-duration|animation-delay|transition-duration|transition-delay):/.test(body)
    const colorPaint=/^(?:text|ring|border(?:-[\w]+)?)$/.test(prefix) && /(?:#|color-mix\(|rgba?\(|hsla?\(|oklch\()/i.test(body)
    if((geometry||property) && !colorPaint && /\d/.test(outsideTokens))matches.push({rule:'arbitrary',value:candidate,pos:start+m.index})
   }
   matches.sort((a,b)=>a.pos-b.pos).forEach(m=>add(m.rule,m.value,m.pos))
  }
  ts.forEachChild(n,visit)
 }
 visit(ast)
 return findings.sort((a,b)=>a.line-b.line)
}
const identity=x=>JSON.stringify([x.path,x.rule,x.value])
export function compareBaseline(current, baseline) {
 const available=new Map()
 for(const b of baseline) { const key=identity(b); available.set(key,(available.get(key)??0)+1) }
 const fresh=[]
 for(const c of current) { const key=identity(c); if(available.get(key)>0) available.set(key,available.get(key)-1); else fresh.push(c) }
 const stale=[]
 for(const b of baseline) { const key=identity(b); if(available.get(key)>0) {stale.push(b); available.set(key,available.get(key)-1)} }
 return {new:fresh,stale}
}
export function validateTokens(css, references=[]) {
 const ast=postcss.parse(css), base=new Map(), contexts=[], errors=[]
 ast.walkRules(rule=>{
  const declarations=new Map()
  rule.walkDecls(/^--/,d=>{if(declarations.has(d.prop))errors.push(`duplicate ${d.prop}; elimină declarația repetată.`);declarations.set(d.prop,d.value)})
  if(rule.selectors.includes(':root') && rule.parent.type==='root')for(const [k,v]of declarations)base.set(k,v)
  else contexts.push(declarations)
 })
 for(const name of references)if(!base.has(name))errors.push(`missing ${name}; definește tokenul înainte de folosire.`)
 for(const definitions of [base,...contexts.map(c=>new Map([...base,...c]))]) {
  const active=new Set(),done=new Set()
  function visit(name){
   if(active.has(name)){errors.push(`cycle ${name}; rupe referința circulară.`);return}
   if(done.has(name))return
   active.add(name)
   for(const m of (definitions.get(name)??'').matchAll(/var\((--[\w-]+)/g)) {
    if(definitions.has(m[1]))visit(m[1])
    else if(m[1].startsWith('--cv-'))errors.push(`missing ${m[1]}; definește dependența tokenului ${name}.`)
   }
   active.delete(name);done.add(name)
  }
  for(const name of definitions.keys())visit(name)
 }
 return [...new Set(errors)]
}
export function previousExceptions(root, current, fallback) {
 const file='scripts/design-tokens/exceptions.json'
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024}).trim()
 try {
  const revision=git('log','-1','--format=%H','--',file)
  if(!revision)return fallback
  const committed=JSON.parse(git('show',`${revision}:${file}`)).findings
  if(JSON.stringify(current)!==JSON.stringify(committed))return committed
  try{return JSON.parse(git('show',`${revision}^:${file}`)).findings}catch{return fallback}
 }catch{return fallback}
}
export function inspectTokens(root='.') {
 const references=new Set()
 const current=componentFiles(root).flatMap(p=>{
  const text=readFileSync(path.join(root,p),'utf8')
  for(const match of text.matchAll(/var\((--cv-(?:size|color|text|tracking|shadow|layer|radius|duration|grid)-[\w-]+)/g))references.add(match[1])
  return scanSource(p,text)
 })
 const baseline=JSON.parse(readFileSync(path.join(root,'scripts/design-tokens/exceptions.json'),'utf8'))
 const result=compareBaseline(current,baseline.findings)
 // The private repository kept its starting findings under audit/; the public one starts from the list it shipped with.
 const before=path.join(root,'audit/ASTRA-111/source-before.json')
 const original=existsSync(before)?JSON.parse(readFileSync(before,'utf8')):baseline.findings
 const additions=compareBaseline(baseline.findings,previousExceptions(root,baseline.findings,original)).new
 const styles=path.join(root,'app')
 let tokenCss=readFileSync(path.join(styles,'design-tokens.css'),'utf8')
 const globals=path.join(styles,'globals.css')
 if(existsSync(globals)){
  postcss.parse(readFileSync(globals,'utf8')).walkAtRules('import',rule=>{
   if(/^["']\.\/styles\/ui-tokens\.css["']$/.test(rule.params)){
    tokenCss+='\n'+readFileSync(path.join(styles,'styles/ui-tokens.css'),'utf8')
   }
  })
 }
 const errors=validateTokens(tokenCss,references)
 return {...result, additions, errors, count:current.length, keys:result.new.map(identity)}
}
export function run(root='.') {
 const result=inspectTokens(root)
 for(const f of result.additions)console.warn(`AVERTISMENT ${f.path}:${f.line}: excepție adăugată peste lista anterioară; elimină excepția nouă și folosește tokenuri.`)
 for(const f of result.new)console.warn(`AVERTISMENT ${f.message}`)
 for(const f of result.stale)console.warn(`AVERTISMENT ${f.path}:${f.line}: excepție eliminată ${f.rule}; șterge intrarea veche din scripts/design-tokens/exceptions.json.`)
 for(const message of result.errors)console.warn(`AVERTISMENT app/design-tokens.css: ${message}`)
 console.log(`Design tokens: ${result.new.length} noi, ${result.stale.length} excepții de eliminat, ${result.count} apariții. CI verifică fiecare valoare față de inventar.`)
 return result
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))run()
