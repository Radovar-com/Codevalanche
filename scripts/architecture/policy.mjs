import { existsSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import config from '../../.dependency-cruiser.cjs'
import rustPolicy from './rust-policy.json' with { type: 'json' }
export const product = p => /^(app|components|lib|hooks|src|desktop\/bridge)\//u.test(p) && !/(?:^|\/)(tests|__tests__|fixtures)\//u.test(p)
const webRemote = p => /^web-remote\//u.test(p) && !/(?:^|\/)(tests|__tests__|fixtures)\//u.test(p)
export const architectureSource = p => product(p) || webRemote(p)
// A Next.js route entry (page, layout, template, loading, error, not-found, default) without "use client"
// is a server component: it runs on the server and may read the server. Every other .tsx under app/ is UI.
const routeEntry = /^app\/(?!api\/)(?:.*\/)?(?:page|layout|template|loading|error|not-found|default)\.tsx$/u
export const serverComponent = (p, read = file => existsSync(file) ? readFileSync(file, 'utf8') : null) => {
 if(!routeEntry.test(p))return false
 const text=read(p)
 return text!==null && !/^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/u.test(text)
}
const ui = p => /^(app\/(?!api\/).*\.(tsx)|components\/|lib\/ui\/|hooks\/)/u.test(p) && !serverComponent(p)
const base = p => /^lib\/(core|contracts|generated|localization)\//u.test(p) || /(?:Contract|Schemas?|Types)\.ts$/u.test(p)
const entryRulePrefix = 'public-entry-'
const publicEntries = new Map(config.forbidden
 .filter(rule => rule.name.startsWith(entryRulePrefix))
 .map(rule => [rule.name.slice(entryRulePrefix.length), { path: new RegExp(rule.to.pathNot, 'u'), fix: rule.comment }]))
const area = p => {
 const desktop = /^lib\/desktop\/([^/]+)\//u.exec(p)?.[1]
 if(publicEntries.has(desktop))return desktop
 return /^lib\/codevalanche\/(voice|chat|git|automations|plugins)\//u.exec(p)?.[1] ?? null
}
/** Public entries and direct dependencies of the owners present in the checked product graph. */
export function publicOwners(modules) {
 return [...publicEntries].flatMap(([owner, entry]) => {
  const scope = "lib/desktop/" + owner
  const contains = file => file.startsWith(scope + "/")
  const sources = modules.filter(module => product(module.source) && contains(module.source))
  if (!sources.length) return []

  const entries = sources.map(module => module.source).filter(file => entry.path.test(file)).sort()
  const dependencies = new Set(sources.flatMap(module => module.dependencies
   .map(dependency => dependency.resolved)
   .filter(file => product(file) && !contains(file))))
  return [{ owner, scope, entries, dependencies: [...dependencies].sort() }]
 }).sort((left, right) => left.owner.localeCompare(right.owner))
}

const runtime = d => d.preCompilationOnly !== undefined ? !d.preCompilationOnly : !d.dependencyTypes?.includes('type-only')
export function cycleEdges(nodes) {
 const cyclic=new Set()
 for(const group of cycleGroups(nodes)){const members=new Set(group);for(const from of group)for(const to of nodes.get(from)??[])if(members.has(to))cyclic.add(`${from} → ${to}`)}
 return cyclic
}
/** Each loop as its sorted member list (a strongly connected group of two or more, or one that imports itself). */
export function cycleGroups(nodes) {
 let serial=0
 const index=new Map(),low=new Map(),stack=[],active=new Set(),groups=[]
 function visit(a){
  index.set(a,serial);low.set(a,serial++);stack.push(a);active.add(a)
  for(const b of nodes.get(a)??[]){
   if(!nodes.has(b))continue
   if(!index.has(b)){visit(b);low.set(a,Math.min(low.get(a),low.get(b)))}else if(active.has(b))low.set(a,Math.min(low.get(a),index.get(b)))
  }
  if(low.get(a)!==index.get(a))return
  const group=[];let b
  do{b=stack.pop();active.delete(b);group.push(b)}while(b!==a)
  if(group.length>1||(nodes.get(a)??[]).includes(a))groups.push(group.sort())
 }
 for(const a of nodes.keys())if(!index.has(a))visit(a)
 return groups.sort((x,y)=>x.join('|').localeCompare(y.join('|')))
}
/** The runtime loops of the product TypeScript graph, each as "a | b | c". Type-only edges are erased and do not count. */
export function runtimeLoops(modules) {
 const local=modules.filter(m=>product(m.source)), names=new Set(local.map(m=>m.source))
 const edges=new Map(local.map(m=>[m.source,m.dependencies.filter(runtime).map(d=>d.resolved).filter(p=>names.has(p))]))
 return cycleGroups(edges).map(group=>group.join(' | '))
}
/**
 * The architecture gate's verdict. Everything here stops a commit; nothing only warns.
 *   - a finding that is not on the exception list;
 *   - an exception added since the reference list (the list can only shrink), or one that was retired;
 *   - a runtime loop that is not on the loop list, or more loops than the list allows;
 *   - a graph that could not be read whole (cargo metadata failed, or a local import does not resolve).
 * Exceptions and loops that no longer exist are notes: `--prune` shortens the lists.
 */
export function gateVerdict({actual,baseline,reference,retired=[],loops,allowedLoops,metadataErrors=[],unresolvedLocal=[]}) {
 const stops=[],notes=[]
 const comparison=compareBaseline(actual,baseline)
 for(const f of comparison.newFindings)stops.push(`${f.rule}: ${f.from} → ${f.to}; ${f.fix}`)
 for(const w of auditBaseline(baseline,reference,retired))stops.push(`${w}; lista de excepții poate doar să scadă`)
 const permitted=new Set(allowedLoops.permise)
 for(const loop of loops)if(!permitted.has(loop))stops.push(`buclă nouă la rulare: ${loop}; rupeți-o (extrageți contractul comun sub ambele module)`)
 if(loops.length>allowedLoops.maxim)stops.push(`bucle la rulare: ${loops.length}, plafonul e ${allowedLoops.maxim}`)
 for(const f of metadataErrors)stops.push(`cargo-metadata: ${f.file} nu a putut fi citit`)
 for(const u of unresolvedLocal)stops.push(`import nerezolvat: ${u.from} → ${u.module}`)
 if(comparison.stale.length)notes.push(`${comparison.stale.length} excepții nu mai există; rulați npm run verifica:schimbarea -- --suita architecture:check -- --prune ca lista să scadă`)
 const gone=allowedLoops.permise.filter(loop=>!loops.includes(loop))
 if(gone.length)notes.push(`${gone.length} bucle de pe listă au dispărut; rulați npm run verifica:schimbarea -- --suita architecture:check -- --prune`)
 return {stops,notes,comparison}
}
export function findings(modules) {
 const local=modules.filter(m=>product(m.source)), byName=new Map(local.map(m=>[m.source,m]))
 const edges=new Map(local.map(m=>[m.source,m.dependencies.filter(runtime).map(d=>d.resolved).filter(p=>byName.has(p))]))
 const cycles=cycleEdges(edges)
 const server=serverReachability(local)
 const out=[]
 const add=(rule,from,to,fix,module)=>out.push({id:`${rule}|${from}|${to}`,rule,from,to,module,fix})
 for(const m of modules.filter(module => architectureSource(module.source)))for(const d of m.dependencies){
  const from=m.source,to=d.resolved
  const isProduct = product(from)
  const targetArea=area(to),entry=publicEntries.get(targetArea)
  // Diagnostics owns one public entry for both Studio and the deployed Web Remote renderer.
  if(entry && product(to) && (isProduct || targetArea==='diagnostics') && area(from)!==targetArea && !entry.path.test(to))add('zone-public-entry',from,to,entry.fix,d.module)
  if(!isProduct)continue
  if(/^lib\/desktop\/[^/]+\/index\.ts$/u.test(from) && area(from) && runtime(d) && (server.has(to)||isServerDependency(d)))add('browser-port-to-server',from,to,'mutați exportul server în server/index.ts și păstrați portul browser fără I/O server',d.module)
  if(!product(to)){
   if(ui(from) && runtime(d) && isServerDependency(d))add('ui-to-server',from,to,'folosiți clientul API și portul browser în locul modulului server',d.module)
   continue
  }
  if(base(from) && !base(to) && /^(app|components|lib\/(desktop|agent|ai|codevalanche))\//u.test(to))add('base-to-product',from,to,'extrageți tipul sau utilitarul comun sub ambele zone',d.module)
  if(/^app\/api\//u.test(to) && !/^app\/api\//u.test(from))add('service-to-api',from,to,'extrageți serviciul comun sub rută și importați acel serviciu',d.module)
  if(!runtime(d))continue
  if(ui(from) && server.has(to))add('ui-to-server',from,to,'folosiți contractul browser și ruta API în locul implementării server',d.module)
  if(!ui(from) && !serverComponent(from) && (server.has(from)||/^app\/api\//u.test(from)) && ui(to))add('server-to-react',from,to,'extrageți datele comune într-un modul fără React',d.module)
  if(cycles.has(`${from} → ${to}`))add('runtime-cycle',from,to,'extrageți contractul comun sub ambele module pentru a rupe ciclul',d.module)
 }
 return [...new Map(out.map(f=>[f.id,f])).values()].sort((a,b)=>a.id.localeCompare(b.id))
}
export function compareBaseline(actual, baseline) {
 const previous=new Set(baseline),current=new Set(actual.map(f=>f.id))
 return {newFindings:actual.filter(f=>!previous.has(f.id)),stale:baseline.filter(id=>!current.has(id))}
}
export function rustFindings(crates) {
 const rank=n=>rustPolicy.layers.find(layer=>new RegExp(layer.pattern,'u').test(n)).rank
 const map=new Map(crates.map(c=>[c.name,c])),edges=new Map(crates.map(c=>[c.name,c.dependencies.filter(n=>map.has(n))]))
 const cycles=cycleEdges(edges),out=[]
 for(const c of crates)for(const target of edges.get(c.name)){
  for(const [rule,bad,fix] of [['rust-layer',rank(c.name)<rank(target),'mutați contractul comun într-un crate inferior'],['rust-cycle',cycles.has(`${c.name} → ${target}`),'extrageți contractul comun pentru a rupe ciclul de crate-uri']])if(bad)out.push({id:`${rule}|${c.name}|${target}`,rule,from:c.file,to:map.get(target).file,fix})
 }
 return out
}
export const nativeRules = config.forbidden
export function auditBaseline(baseline, ceiling, retired=[]) {
 const allowed=new Set(ceiling),removed=new Set(retired),seen=new Set(),warnings=[]
 for(const id of baseline){
  if(!allowed.has(id))warnings.push(`excepție nouă: ${id}`)
  if(removed.has(id))warnings.push(`excepție retrasă: ${id}`)
  if(seen.has(id))warnings.push(`excepție duplicată: ${id}`)
  seen.add(id)
 }
 return warnings
}

const isServerDependency=d=>d.module==='server-only' || isBuiltin(d.module??d.resolved) || d.protocol==='node:'
export function serverReachability(modules) {
 const names=new Set(modules.map(m=>m.source))
 const edges=new Map(modules.map(m=>[m.source,m.dependencies.filter(runtime).map(d=>d.resolved).filter(p=>names.has(p))]))
 const server=new Set(modules.filter(m=>m.dependencies.some(d=>runtime(d) && isServerDependency(d))).map(m=>m.source))
 // Propagate server reachability without treating an erased type import as executable.
 const parents=new Map()
 for(const [from,targets] of edges)for(const to of targets){if(!parents.has(to))parents.set(to,[]);parents.get(to).push(from)}
 const queue=[...server]
 for(let i=0;i<queue.length;i++)for(const p of parents.get(queue[i])??[])if(!server.has(p)){server.add(p);queue.push(p)}
 return server
}
export function prunePlan(actual,baseline,retired=[],complete=true) {
 if(!complete)return {baseline,retired,skipped:true}
 const current=new Set(actual.map(f=>f.id)),stale=baseline.filter(id=>!current.has(id))
 return {baseline:baseline.filter(id=>current.has(id)),retired:[...new Set([...retired,...stale])].sort(),skipped:false}
}
