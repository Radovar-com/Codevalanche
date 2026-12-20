import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
export function scanScreenStates(file, source) {
 const sf=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
 const imports=new Map()
 for(const statement of sf.statements) if(ts.isImportDeclaration(statement)){
  const bindings=statement.importClause?.namedBindings
  if(bindings&&ts.isNamedImports(bindings))for(const item of bindings.elements)imports.set(item.name.text,item.propertyName?.text??item.name.text)
 }
 const records=[]
 function visit(node){
  if(ts.isJsxElement(node)||ts.isJsxSelfClosingElement(node)){
   const element=ts.isJsxElement(node)?node.openingElement:node
   const tag=element.tagName.getText(sf), original=imports.get(tag)??tag
   const text=node.getText(sf)
   const attrs=element.attributes.getText(sf)
   const native=/^[a-z]/.test(tag)
   const nested=ts.isJsxElement(node)&&node.children.some(child=>ts.isJsxElement(child)||ts.isJsxSelfClosingElement(child)||ts.isJsxFragment(child)||ts.isJsxExpression(child)&&child.expression&&hasJsx(child.expression))
   const kinds=[]
   if(/^(LoadingState|EmptyState|ErrorState|BusyIndicator)$/.test(original))kinds.push('shared-'+original)
   else if(original==='Spinner'||/^Loader(?:2|Circle|Pinwheel)?$/.test(original)||hasOwnSpinAttribute(element.attributes)) kinds.push('spinner')
   else if(/Skeleton/.test(original)&&original!=='Skeleton') kinds.push('skeleton')
   if(native&&!nested){
    const content=ts.isJsxElement(node)?node.children.filter(c=>!ts.isJsxExpression(c)||c.expression).map(c=>c.getText(sf)).join(' '):''
    if(/(?:["'][\w.]*\.(?:no[A-Z]\w*|\w*[Ee]mpty\w*)["']|uiEmptyStateCopy\.|(?:\binput\.empty(?:Label|Text|Message)?\b|\bempty(?:Label|Text|Message)\b)|\b[Nn]o (?:items|results|matches|files|tasks|conversations)\b|Nu (?:există|sunt) )/.test(content)||/emptyStateCopy\.body/.test(content)||/data-[\w-]*state=["']empty["']/.test(attrs)||isEmptyBranch(node)) kinds.push('empty')
    else if(/(?:["'][\w.]*\.(?:loading\w*|reading\w*|scanning\w*)["'])/.test(content))kinds.push('loading')
    if(/role=["']alert["']/.test(attrs)) kinds.push('error')
   }
   if(kinds.length){let owner=node.parent;while(owner&&!ts.isFunctionDeclaration(owner)&&!ts.isArrowFunction(owner))owner=owner.parent
    const signature=owner&&ts.isFunctionDeclaration(owner)?owner.name?.getText(sf):'render'
    // The hash is of the LF text: a Windows checkout (core.autocrlf) must match the reviewed hashes.
    records.push({file,line:sf.getLineAndCharacterOfPosition(node.getStart()).line+1,owner:signature,kinds,tag,hash:createHash('sha256').update(text.replace(/\r\n/g,'\n')).digest('hex'),source:text})
   }
  }
  ts.forEachChild(node,visit)
 }
 function hasOwnSpinAttribute(attributes) {
  const cues = [...attributes.getText(sf).matchAll(/animate-spin/g)]
  if (!cues.length) return false
  // The main visitor already inspects JSX passed as an attribute's value.
  const nested = []
  function collect(node) {
   if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
    nested.push({ start: node.getStart(sf), end: node.end })
    return
   }
   ts.forEachChild(node, collect)
  }
  ts.forEachChild(attributes, collect)
  const start = attributes.getStart(sf)
  return cues.some(({ index }) => !nested.some(node => node.start <= start + index && start + index < node.end))
 }
 function isEmptyBranch(node){
  for(let parent=node.parent;parent&&!ts.isFunctionDeclaration(parent)&&!ts.isArrowFunction(parent);parent=parent.parent){
   if(ts.isConditionalExpression(parent)){
    if (/<(?:LoadingState|EmptyState|ErrorState)\b/.test(parent.whenTrue.getText(sf))) continue
    const condition=parent.condition.getText(sf)
    if(!condition.includes("||")&&/\.length\s*(?:===|==)\s*0\b/.test(condition)&&node.pos>=parent.whenTrue.pos&&node.end<=parent.whenTrue.end)return true
   }
   if(ts.isIfStatement(parent)&&/\.length\s*(?:===|==)\s*0\b/.test(parent.expression.getText(sf))&&node.pos>=parent.thenStatement.pos&&node.end<=parent.thenStatement.end)return true
  }
  return false
 }
 function hasJsx(node){if(ts.isJsxElement(node)||ts.isJsxSelfClosingElement(node)||ts.isJsxFragment(node))return true;let found=false;ts.forEachChild(node,c=>{if(hasJsx(c))found=true});return found}
 visit(sf);return records
}
export function studioFiles(directory='app/studio'){
 return fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?studioFiles(path.join(directory,entry.name)):entry.name.endsWith('.tsx')?[path.join(directory,entry.name)]:[])
}
export function inventory(ref){
 const files=ref?execFileSync('git',['ls-tree','-r','--name-only',ref,'--','app/studio'],{encoding:'utf8'}).trim().split('\n').filter(f=>f.endsWith('.tsx')):studioFiles()
 // Repository paths with '/', as protected.json and the exclusions name them, on Windows too.
 return files.map(file=>file.split(path.sep).join('/')).flatMap(file=>scanScreenStates(file,ref?execFileSync('git',['show',`${ref}:${file}`],{encoding:'utf8',maxBuffer:4*1024*1024}):fs.readFileSync(file,'utf8')))
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const ref=process.argv[2]==='--before'?'origin/main':undefined
 const rows=inventory(ref);const out=ref?'audit/astra77/inventory-before.json':'audit/astra77/inventory-after.json'
 fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,JSON.stringify(rows,null,2)+'\n');console.log(`${rows.length} presentations → ${out}`)
}
