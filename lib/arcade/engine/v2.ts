import { actions, GameError, type CraftedAction, type CraftedFault, type CraftedCampaign, type LevelV2, type RunV2, type CraftedStatus, type CraftedGame } from "../contracts/index.ts"
import { maxGameBytes, parseGame } from "./v1.ts"

const fail = (code:CraftedFault):never => { throw new GameError(code) }
const gameFields=["version","title","theme","avatar","colors","difficulty","levels"]
const levelFields=["mechanic","turns","board"]
const runFields=["version","spec","level","moves","best"]
const stableKeys=[...gameFields,...levelFields]
const MAX_SAVE_BYTES=8192
const SIZE=49
const directions=[-1,1,-7,7]
const neighbors=new Int8Array(SIZE*4)
for(let i=0;i<SIZE;i++) for(let d=0;d<4;d++) {
  const pos=i+directions[d]
  neighbors[i*4+d]=pos<0||pos>=SIZE||(d===0&&i%7===0)||(d===1&&i%7===6)?-1:pos
}

function json(raw:string,limit:number):unknown {
  if(typeof raw!=="string"||raw.length>limit||new TextEncoder().encode(raw).length>limit) fail("size")
  try { return JSON.parse(raw) } catch { return fail("json") }
}
function record(obj:unknown,keys:string[]):Record<string,unknown> {
  if (!obj || typeof obj!=="object" || Array.isArray(obj) || Object.keys(obj).length!==keys.length ||
      !keys.every(key=>Object.hasOwn(obj,key))) return fail("shape")
  return obj as Record<string,unknown>
}
// The outer and nested shapes are fixed. Count every JSON property token as
// well as validating the decoded objects, so overwritten duplicate names fail.
function checkNames(raw:string, expected:number) {
  if((raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length??0)!==expected) fail("shape")
}

function levelShape(input:unknown):LevelV2 {
  const {mechanic,turns,board}=record(input,levelFields)
  if((mechanic!=="push"&&mechanic!=="portal"&&mechanic!=="switch") ||
      typeof turns!=="number"||!Number.isInteger(turns)||turns<3||turns>60) return fail("rules")
  if(!Array.isArray(board)||board.length!==7||
    !board.every(row=>typeof row==="string"&&/^[.#@*!BPSD]{7}$/.test(row))) return fail("board")
  const map=board.join("")
  const count=(tile:string)=>map.split(tile).length-1
  if(count("@")!==1||count("*")!==1||count("!")>8||
    count("B")!==Number(mechanic==="push")||count("P")!==2*Number(mechanic==="portal")||
    count("S")!==Number(mechanic==="switch")||count("D")!==Number(mechanic==="switch")) return fail("tiles")
  return {mechanic,turns,board:board.slice()}
}

function validated(raw:string,obj:unknown):CraftedCampaign {
  const {version,title,theme,avatar,colors,difficulty,levels}=record(obj,gameFields)
  if(version!==2||!Array.isArray(levels)||levels.length<3||levels.length>5) return fail("shape")
  checkNames(raw,gameFields.length+levels.length*levelFields.length)
  if(typeof title!=="string"||title.length>52||!title.trim()||
    !/^[\p{L}\p{M}\p{N} .,!‘’'\-]+$/u.test(title)||!/[\p{L}\p{N}]/u.test(title)) return fail("title")
  if((theme!=="forest"&&theme!=="space"&&theme!=="ocean")||(avatar!=="cat"&&avatar!=="fox"&&avatar!=="robot")||
    (difficulty!==1&&difficulty!==2&&difficulty!==3)) return fail("rules")
  if(!Array.isArray(colors)||colors.length!==3||!colors.every(c=>typeof c==="string"&&/^#[\da-fA-F]{6}$/.test(c))||
    new Set(colors.map(c=>c.toLowerCase())).size!==3) return fail("colors")
  const maps=levels.map(levelShape)
  if(new Set(maps.map(x=>x.board.join(""))).size!==maps.length) return fail("board")
  const game:CraftedCampaign={version,title:title.trim(),theme,avatar,colors:[colors[0],colors[1],colors[2]],difficulty,levels:maps}
  for(const level of maps) {
    const m=arena(level)
    const result=search(m,m.begin,level.turns)
    if (!result.route) return fail("unsolved")
    // Refuse a cosmetic portal or a switch which can be ignored altogether.
    if(result.route.length<3||(!m.push&&search(m,m.begin,SIZE,true).route)) return fail("rules")
  }
  return game
}
export function parseGameV2(raw:string):CraftedCampaign { return validated(raw,json(raw,maxGameBytes)) }
export function parseAnyGame(raw:string):CraftedGame {
  const obj=json(raw,maxGameBytes)
  return obj && typeof obj==="object" && "version" in obj && obj.version===2 ? validated(raw,obj) : parseGame(raw)
}

// Carry exactly one variable axis in addition to the player's cell. For push,
// it is the crate position. For switch it is one bit. Portals have no memory.
type Arena={tiles:string;begin:number;goal:number;push:boolean;door:boolean;first:number;second:number;bound:number}
function arena(level:LevelV2):Arena {
  const tiles=level.board.join("")
  const push=level.mechanic==="push",door=level.mechanic==="switch"
  return {tiles,begin:tiles.indexOf("@")+(push?tiles.indexOf("B")*SIZE:0),goal:tiles.indexOf("*"),
    push,door,first:tiles.indexOf("P"),second:tiles.lastIndexOf("P"),bound:SIZE*(push?SIZE:door?2:1)}
}
function won(m:Arena,id:number) { return (m.push?Math.floor(id/SIZE):id%SIZE)===m.goal }
function transition(m:Arena,id:number,d:number,withoutFeature=false) {
  const cell=id%SIZE
  let extra=Math.floor(id/SIZE)
  let to=neighbors[cell*4+d]
  if(to<0) return -1
  const mark=m.tiles[to]
  if(mark==="#"||(mark==="D"&&(!extra||withoutFeature))) return -1
  if(m.push&&to===extra) {
    const ahead=neighbors[to*4+d]
    if(ahead<0||m.tiles[ahead]==="#"||m.tiles[ahead]==="!") return -1
    extra=ahead
  } else if(mark==="P") {
    if(withoutFeature) return -1
    to=to===m.first?m.second:m.first
    if(to===cell) return -1
  } else if(mark==="S") extra=1
  return extra*SIZE+to
}

// Unit-cost BFS. No copies of path strings in the hot loop. Earliest arrival
// always dominates a later visit to the same (character, crate / gate) state.
function search(m:Arena,initial:number,turns:number,withoutFeature=false) {
  const queue=new Int16Array(m.bound)
  const via=new Int16Array(m.bound)
  const depth=new Uint8Array(m.bound)
  queue[0]=initial
  via[initial]=-1
  let tail=1
  for(let head=0;head<tail;head++) {
    const current=queue[head]
    if(won(m,current)) {
      let route=""
      for(let node=current;node!==initial;) {
        const edge=via[node]-1
        route=actions[edge%4]+route
        node=Math.floor(edge/4)
      }
      return {route,visited:tail,bound:m.bound}
    }
    if(depth[current]>=turns) continue
    for(let d=0;d<4;d++) {
      const after=transition(m,current,d,withoutFeature)
      if(after<0||via[after]||m.tiles[after%SIZE]==="!") continue
      via[after]=current*4+d+1
      depth[after]=depth[current]+1
      queue[tail++]=after
    }
  }
  return {route:null,visited:tail,bound:m.bound}
}

function mapAt(game:CraftedCampaign,level:number) {
  if(!Number.isInteger(level)||level<0||level>=game.levels.length) return fail("rules")
  return game.levels[level]
}
function idOf(run:RunV2) { return run.cell+SIZE*(run.box<0?Number(run.open):run.box) }
export function inspectV2(game:CraftedCampaign,level:number,initial?:RunV2) {
  const spec=mapAt(game,level)
  const m=arena(spec)
  if(initial&&initial.level!==level) return fail("rules")
  if(initial?.status==="lost") return {route:null,visited:0,bound:m.bound}
  return search(m,initial?idOf(initial):m.begin,spec.turns-(initial?.moves.length??0))
}
export function solveV2(game:CraftedCampaign,level:number,initial?:RunV2) {
  return inspectV2(game,level,initial).route
}
function points(game:CraftedCampaign,level:number,count:number) {
  return (500+10*(game.levels[level].turns-count))*game.difficulty
}
function fresh(game:CraftedCampaign,level:number,best:string[]):RunV2 {
  const m=arena(mapAt(game,level))
  return {level,cell:m.begin%SIZE,box:m.push?Math.floor(m.begin/SIZE):-1,open:false,moves:"",status:"playing",score:0,
    best,completed:best.filter(Boolean).length,total:best.reduce((sum,route,i)=>sum+(route?points(game,i,route.length):0),0)}
}
export function startV2(game:CraftedCampaign) { return fresh(game,0,game.levels.map(()=>"")) }
export function selectLevelV2(game:CraftedCampaign,run:RunV2,level:number) {
  if(level>run.completed) return fail("rules")
  return level===run.level ? run : fresh(game,level,run.best)
}
export function resetV2(game:CraftedCampaign,run:RunV2) { return fresh(game,run.level,run.best) }

function advance(game:CraftedCampaign,m:Arena,run:RunV2,action:CraftedAction):RunV2 {
  const d=actions.indexOf(action)
  if(run.status!=="playing"||d<0||d>=4) return run
  const id=transition(m,idOf(run),d)
  if(id<0) return run
  const cell=id%SIZE, moves=run.moves+action, level=run.level
  const status:CraftedStatus=m.tiles[cell]==="!"?"lost":won(m,id)?"won":moves.length===game.levels[level].turns?"lost":"playing"
  const score=status==="won"?points(game,level,moves.length):0
  let {best,completed,total}=run
  const old=best[level]
  if(score && (!old||moves.length<old.length)) {
    completed+=Number(!old)
    total+=score-(old?points(game,level,old.length):0)
    best=best.slice()
    best[level]=moves
  }
  return {level,cell,box:m.push?Math.floor(id/SIZE):-1,open:m.door&&id>=SIZE,moves,status,score,best,completed,total}
}
export function stepV2(game:CraftedCampaign,run:RunV2,action:CraftedAction) {
  return advance(game,arena(mapAt(game,run.level)),run,action)
}
function canonical(game:CraftedCampaign) { return JSON.stringify(game,stableKeys) }
export function saveGameV2(game:CraftedCampaign,run:RunV2) {
  return JSON.stringify({version:2,spec:canonical(game),level:run.level,moves:run.moves,best:run.best})
}
export function restoreGameV2(game:CraftedCampaign,raw?:string|null):RunV2 {
  if(raw==null) return startV2(game)
  const {version,spec,level,moves,best}=record(json(raw,MAX_SAVE_BYTES),runFields)
  checkNames(raw,runFields.length)
  if(version!==2||typeof level!=="number"||!Number.isInteger(level)||level<0||level>=game.levels.length||
    spec!==canonical(game)||!Array.isArray(best)||best.length!==game.levels.length) return fail("save")
  function replay(initial:RunV2,path:unknown) {
    const stage=game.levels[initial.level]
    if(typeof path!=="string"||path.length>stage.turns||!/^[LRUD]*$/.test(path)) return fail("save")
    const m=arena(stage)
    let run=initial
    for(const cmd of path) {
      const next=advance(game,m,run,cmd as CraftedAction)
      if(next===run) return fail("save")
      run=next
    }
    return run
  }
  let history=startV2(game)
  for(const [i,path] of best.entries()) {
    if(path==="") continue
    if(i!==history.completed) return fail("save")
    history=replay(fresh(game,i,history.best),path)
    if(history.status!=="won") return fail("save")
  }
  if(level>history.completed) return fail("save")
  const run=replay(fresh(game,level,history.best),moves)
  if(run.best!==history.best) return fail("save")
  return run
}

// The single-file player executes this finite table. A node contains no source
// code, commands from the author or executable URLs. A later visit to the same
// layout has fewer turns, so distance is enforced by the player, not the id.
export type CampaignNode=[cell:number, mask:0, status:CraftedStatus, points:number, edges:number[], box:number, open:boolean]
function compileLevel(game:CraftedCampaign,level:LevelV2) {
  const m=arena(level)
  const ids=new Int16Array(m.bound)
  const queue=new Int16Array(m.bound)
  const depth=new Uint8Array(m.bound)
  const nodes:CampaignNode[]=[]
  let length=0
  function add(id:number,distance:number) {
    if(ids[id]) return ids[id]-1
    queue[length]=id
    depth[length]=distance
    ids[id]=++length
    return length-1
  }
  add(m.begin,0)
  for(let i=0;i<length;i++) {
    const id=queue[i],cell=id%SIZE
    const status:CraftedStatus=m.tiles[cell]==="!"?"lost":won(m,id)?"won":"playing"
    const edges=[-1,-1,-1,-1]
    if(status==="playing"&&depth[i]<level.turns) for(let d=0;d<4;d++) {
      const after=transition(m,id,d)
      if(after>=0) edges[d]=add(after,depth[i]+1)
    }
    nodes.push([cell,0,status,status==="won"?500*game.difficulty:0,edges,
      m.push?Math.floor(id/SIZE):-1,m.door&&id>=SIZE])
  }
  return nodes
}
export function compileGameV2(input:CraftedCampaign) {
  const game=parseGameV2(JSON.stringify(input))
  return {game,graphs:game.levels.map(level=>compileLevel(game,level))}
}
