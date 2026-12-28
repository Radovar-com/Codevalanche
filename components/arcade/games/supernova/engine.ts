import type { ArcadePoint } from "../../point.ts"
export type Planet = ArcadePoint & { radius:number }
type Star = ArcadePoint & { shield:boolean }
type NovaSky = { stars:Star[]; planets:Planet[]; shots:number }
type NovaRun = { level:number; score:number; hp:number[]; left:number; end:null|"won"|"lost"; combo:number }
type Vertex = ArcadePoint & { distance:number }
export type Path = { vertices:Vertex[]; hits:{ id:number; distance:number }[] }
export const origin = {x:160,y:231}
export const range = 650
const limit = 72
export const clamp = (angle:number) => Math.round(Math.max(-limit,Math.min(limit,angle)))
export const aim = (x:number,y:number) => clamp(Math.atan2(x-origin.x,Math.max(8,origin.y-y))*180/Math.PI)
const levelsData: number[][][] = [
  [[35,78],[78,40],[124,116],[158,52],[204,92],[274,139],[53,158],[232,175],[92,197],[172,163]],
  [[217,78],[270,201],[61,173],[278,26],[103,189],[154,26],[136,104],[232,27],[176,117],[218,155]],
  [[180,143],[294,171],[135,36],[188,91],[50,145],[28,75],[232,197],[260,74],[90,53],[48,201],[232,109]],
  [[121,185,1],[59,94],[99,73],[126,32],[243,139],[34,151],[280,103],[106,121],[153,159],[181,55],[221,178]],
  [[32,192,1],[156,51],[178,138],[128,174],[292,93],[283,34],[221,202],[260,201],[31,39],[29,92],[218,116]],
  [[102,84,1],[55,77],[292,79],[148,28],[227,41],[242,77],[67,143],[290,165],[184,74],[279,25],[205,196],[92,183]],
  [[149,162,1],[234,43],[195,195],[286,192],[100,187],[29,77],[270,91],[168,75],[182,117],[61,190],[58,123],[78,72]],
  [[280,160,1],[102,85,1],[39,26],[263,92],[28,91],[275,48],[144,35],[223,55],[130,129],[135,176],[224,193],[76,52]],
  [[80,48,1],[176,48,1],[23,25],[52,182],[276,49],[206,100],[130,61],[258,115],[226,42],[45,116],[175,178],[96,193],[41,65]],
  [[199,28,1],[295,30,1],[148,139],[87,108],[210,169],[265,188],[25,123],[157,177],[248,53],[252,139],[28,168],[147,47],[43,64]],
  [[69,142,1],[277,185,1],[204,119],[64,41],[68,190],[283,67],[184,166],[117,169],[277,130],[234,83],[192,38],[244,25],[134,34]],
  [[90,60,1],[169,73,1],[290,143,1],[216,30],[145,128],[47,196],[134,178],[152,30],[275,65],[180,180],[25,77],[53,33],[36,118],[93,116]],
]
export const levels = levelsData.length
export function sky(level:number):NovaSky {
  const planets: Planet[] = []
  if (level>=3) planets.push({x:level%2?124:199,y:level%3===0?122:102,radius:21})
  if (level>=8) planets.push({x:level%2?237:79,y:158,radius:15})
  return { planets,shots:level>=9?4:5,
    stars:levelsData[level-1].map(([x,y,shield])=>({x,y,shield:!!shield})) }
}

function start(level=1):NovaRun {
  const {stars,shots} = sky(level)
  return {level,score:0,hp:stars.map(s=>s.shield?2:1),left:shots,end:null,combo:0}
}

// Intersect the ray with walls and expanded disks. All distances refer to
// the centre of the comet. The preview, animation and scoring share this path.
export function trace(field:NovaSky, angle:number):Path {
  const vertices:Vertex[] = [{...origin,distance:0}]
  const hits:Path["hits"] = []
  const rad = angle*Math.PI/180
  let dx = Math.sin(rad), dy = -Math.cos(rad)
  let {x,y} = origin
  let distance=0
  const eps = 1e-7
  while (distance<range-eps && vertices.length<64) {
    const wallX = Math.abs(dx)<eps ? Infinity : ((dx>0?313:7)-x)/dx
    const wallY = Math.abs(dy)<eps ? Infinity : ((dy>0?251:7)-y)/dy
    let step = Math.min(range-distance,wallX,wallY)
    let bumper: Planet | null = null
    for (const planet of field.planets) {
      const px=planet.x-x, py=planet.y-y
      const along=px*dx+py*dy
      const disc=(planet.radius+6)**2-(px*dy-py*dx)**2
      if (disc<=eps) continue
      const near=along-Math.sqrt(disc)
      if (near>eps && near<step) { step=near; bumper=planet }
    }
    for (const [id,star] of field.stars.entries()) {
      if (hits.some(h=>h.id===id)) continue
      const sx=star.x-x, sy=star.y-y
      const along=sx*dx+sy*dy
      const disc=16**2-(sx*dy-sy*dx)**2
      if (disc<0) continue
      const offset=along-Math.sqrt(disc)
      if (offset<=step && along+Math.sqrt(disc)>=0) hits.push({id,distance:distance+Math.max(0,offset)})
    }
    x+=dx*step; y+=dy*step; distance+=step
    vertices.push({x,y,distance})
    if (bumper) {
      const nx=(x-bumper.x)/(bumper.radius+6), ny=(y-bumper.y)/(bumper.radius+6)
      const normal=dx*nx+dy*ny
      dx-=2*normal*nx; dy-=2*normal*ny
    } else {
      if (Math.abs(wallX-step)<eps) dx=-dx
      if (Math.abs(wallY-step)<eps) dy=-dy
    }
  }
  hits.sort((a,b)=>a.distance-b.distance)
  return {vertices,hits}
}
export function position(path:Path,distance:number):ArcadePoint {
  for (let i=1;i<path.vertices.length;i++) {
    const a=path.vertices[i-1], b=path.vertices[i]
    if (b.distance<distance) continue
    const k=Math.max(0,distance-a.distance)/(b.distance-a.distance || 1)
    return {x:a.x+(b.x-a.x)*k,y:a.y+(b.y-a.y)*k}
  }
  return path.vertices[path.vertices.length-1]
}
export function shoot(s:NovaRun,angle:number):NovaRun | null {
  if (s.end || !Number.isInteger(angle) || Math.abs(angle)>limit) return null
  const hp=[...s.hp]
  let score=s.score, combo=0
  for (const {id} of trace(sky(s.level),angle).hits) {
    if (!hp[id]) continue
    hp[id]--
    score+=100*++combo
  }
  const left=s.left-1
  const won=hp.every(v=>!v)
  return {level:s.level,hp,score:score+(won?left*250:0),combo,left,end:won?"won":left?null:"lost"}
}

// Each launch can remove at most one layer from a given star. Search
// non-dominated hit sets, branching on the least accessible target first.
export function hint(s:NovaRun):number | null {
  if (s.end) return null
  const field=sky(s.level)
  const choices = new Map<number,number>()
  let all=0,armor=0
  s.hp.forEach((v,i)=>{ if(v) all|=1<<i; if(v===2) armor|=1<<i })
  for (let a=-limit;a<=limit;a++) {
    const mask=trace(field,a).hits.reduce((m,h)=>m|(1<<h.id),0)&all
    if (mask && !choices.has(mask)) choices.set(mask,a)
  }
  const bits=(m:number)=>m.toString(2).split("1").length-1
  const masks=Array.from(choices.keys()).filter(m=>![...choices.keys()].some(n=>n!==m && (m&n)===m))
    .sort((a,b)=>bits(b)-bits(a))
  const options=field.stars.map((_,i)=>masks.filter(m=>m&(1<<i)))
  const failed=new Set<string>()
  function possible(live:number,shield:number,left:number):boolean {
    if (!live) return true
    if (left<=0 || (shield && left===1)) return false
    const key=[live,shield,left].join()
    if (failed.has(key)) return false
    let fewest=masks
    options.forEach((group,i)=>{ if (((shield||live)&(1<<i)) && group.length<fewest.length) fewest=group })
    for (const m of fewest) {
      if (possible((live&~m)|shield,shield&~m,left-1)) return true
    }
    failed.add(key)
    return false
  }
  for (const m of masks) {
    if (possible((all&~m)|armor,armor&~m,s.left-1)) return choices.get(m)!
  }
  return null
}

export type NovaLog = {level:number; best:number[]; angles:number[]; angle:number; flying:boolean}
export function fresh(level=1,best:number[]=[]):NovaLog {
  return {level,best,angles:[],angle:level%2?18:-22,flying:false}
}
export function replay(level:number,angles:number[]) {
  let s=start(level)
  for(const angle of angles) {
    const next=shoot(s,angle)
    if (!next) return null
    s=next
  }
  return s
}
export function restore(raw:string|null):NovaLog {
  try {
    const log:NovaLog=JSON.parse(raw||"null")
    const {level,best,angles,angle,flying}=log
    if (!Array.isArray(best) || best.length>levels || !best.every(v=>Number.isSafeInteger(v)&&v>0&&v<100000) ||
        !Number.isInteger(level) || level<1 || level>Math.min(levels,best.length+1) ||
        !Array.isArray(angles) || angles.length>5 || !Number.isInteger(angle) || Math.abs(angle)>limit ||
        typeof flying!=="boolean") return fresh()
    const run=replay(level,angles)
    if (run && !(run.end && flying) && (run.end!=="won" || best[level-1]>=run.score)) return log
    return fresh()
  } catch {
    // A corrupt or obsolete save starts a new round.
    return fresh()
  }
}
