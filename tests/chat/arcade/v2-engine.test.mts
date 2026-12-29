import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  GameError, actions, exampleV2, examples, parseAnyGame, parseGame, parseGameV2, gameSchemaV2,
  solveV2, inspectV2, resetV2, selectLevelV2, startV2, stepV2, saveGameV2, restoreGameV2,
  compileGameV2, exportAnyHtml, exportHtmlV2, exportHtml, wordsV2, loadEngineLocale,
  type CraftedCampaign, type CraftedAction, type RunV2, type LevelV2,
} from "../../../lib/arcade/engine/index.ts"
import { engineLoaders } from "../../../lib/localization/arcade/loaders.ts"
import * as facade from "../../../components/arcade/workshop/engine.ts"

const raw=JSON.stringify(exampleV2)
const game=parseGameV2(raw)
const solutions=["UURRDRUU","RRUUUUURRUU","LUULUURURDDRRRRUUU"]
const totals=[1080,2160,3260]
test.before(async()=>{ await loadEngineLocale("en") })
function follow(g:CraftedCampaign,start:RunV2,moves:string) {
  return [...moves].reduce((s,c)=>stepV2(g,s,c as CraftedAction),start)
}
function replace(index:number,change:Partial<LevelV2>):CraftedCampaign {
  return {...game,levels:game.levels.map((level,i)=>i===index?{...level,...change}:level)}
}
function openPush(goal:number):LevelV2 {
  const tiles=Array(49).fill(".")
  tiles[38]="@";tiles[24]="B";tiles[goal]="*"
  return {mechanic:"push",turns:60,board:Array.from({length:7},(_,i)=>tiles.slice(i*7,i*7+7).join(""))}
}
const wide:CraftedCampaign={...game,levels:[0,6,42,48,3].map(openPush)}

test("V2 · cold loader shares aliases and exposes no unrelated language",async()=>{
  const url=new URL("../../../lib/localization/arcade/engine-locale.ts?cold",import.meta.url)
  const cold:typeof import("../../../lib/localization/arcade/engine-locale.ts")=await import(url.href)
  assert.throws(()=>cold.words("ro"),/copy_not_loaded/)
  const request=cold.loadEngineLocale("ro_RO")
  assert.equal(request,cold.loadEngineLocale("RO"))
  await request
  assert.equal(cold.words("ro").collect,"Adună toate stelele. Evită țepii.")
  assert.equal(cold.words("ro",["..."]).collect,"Adună toate stelele.")
  assert.equal(cold.engineText("ro").extra.next,"Mai departe")
  for(const other of ["en","ar","pt-BR","zh-TW","hi","de"])assert.throws(()=>cold.words(other),/copy_not_loaded/)
  await Promise.all(["pt","zh-TW","zh-CN","unknown"].map(cold.loadEngineLocale))
  assert.equal(cold.words("zh-HK").lang,"zh-Hant")
  assert.equal(cold.words("zh-Hans-TW").lang,"zh-Hans")
  assert.equal(cold.words("pt-BR").lang,"pt-BR")
  assert.equal(cold.words("invalid!").lang,"en")
})

test("V2 · V1 compatibility entry, strict schema, three to five levels and a solved prompt",()=>{
  assert.equal(facade.parseGame,parseGame)
  assert.equal(facade.parseGameV2,parseGameV2)
  assert.deepEqual(parseAnyGame(JSON.stringify(examples[0])),parseGame(JSON.stringify(examples[0])))
  assert.deepEqual(parseAnyGame(raw),game)
  assert.throws(()=>parseGame(raw),GameError)
  assert.throws(()=>parseGameV2(JSON.stringify(examples[0])),GameError)
  assert.ok(gameSchemaV2.includes(raw))
  for (const n of [3,4,5]) {
    const spec={...wide,levels:wide.levels.slice(0,n)}
    assert.deepEqual(parseGameV2(JSON.stringify(spec)),spec)
  }
  for(const s of [
    "", " ".repeat(4097), "{", "null", "[]", raw.replace('"title":','"title":"x","title":'),
    raw.replace('"turns":','"\\u0074urns":8,"turns":'),raw.replace('"board":','"board":[],"board":'),
    raw.replace('"mechanic":','"__proto__":{},"mechanic":'),
  ])assert.throws(()=>parseAnyGame(s),GameError)
  for(const invalid of [
    {...game,version:3},{...game,script:"alert()"},
    {...game,title:"</template><script>alert()</script>"},{...game,colors:["#000000","#000000","#fff"]},
    {...game,colors:["#000000","url(https://example.test/)","#fff666"]},
    {...game,levels:game.levels.slice(1)},{...game,levels:[...game.levels,...game.levels]},
    {...game,levels:[game.levels[0],game.levels[0],game.levels[1]]},
    replace(0,{mechanic:"portal"}),replace(1,{turns:61}),replace(2,{turns:5.1}),
    replace(2,{board:["...#..*"]}),replace(0,{turns:7}),replace(1,{turns:10}),replace(2,{turns:17}),
    replace(0,{board:["B.....*",".......",".......",".......",".......",".......","@......"]}),
    replace(1,{board:["..P...*",".......",".......",".......",".......",".......","@..P..."]}),
    replace(2,{board:["..D...*",".......",".......",".......",".......",".......","@..S..."]}),
    replace(1,{board:["..P...*",".......",".......",".......",".......",".......","@..P..P"]}),
    replace(0,{board:["..B...*",".......",".......",".......",".......",".......","@..B..."]}),
  ]){
    assert.throws(()=>parseAnyGame(JSON.stringify(invalid)),GameError)
    assert.throws(()=>exportHtmlV2(invalid as CraftedCampaign),GameError)
  }
})

test("V2 · crate, portal and switch mechanics, history-only saves, unlocked levels and best scores",()=>{
  let run=startV2(game)
  assert.equal(run.box,24)
  assert.throws(()=>selectLevelV2(game,run,1),GameError)
  assert.throws(()=>selectLevelV2(game,run,-1),GameError)
  assert.equal(stepV2(game,run,"W"),run)
  assert.equal(follow(game,run,"UL").status,"lost")
  const timeout=follow(game,run,"UD".repeat(6))
  assert.equal(timeout.status,"lost")
  assert.equal(solveV2(game,0,timeout),null)
  const exact=replace(0,{turns:8})
  assert.equal(follow(exact,startV2(exact),solutions[0]).status,"won")
  for(const [index,path] of solutions.entries()){
    run=selectLevelV2(game,run,index)
    assert.equal(solveV2(game,index),path)
    const audit=inspectV2(game,index)
    assert.equal(audit.bound,[2401,49,98][index])
    assert.ok(audit.visited<=audit.bound)
    let crossed=false
    for(const [i,token] of [...path].entries()){
      const before=run
      run=stepV2(game,run,token as CraftedAction)
      assert.notEqual(before,run)
      assert.deepEqual(restoreGameV2(game,saveGameV2(game,run)),run)
      assert.equal(solveV2(game,index,run)?.length,path.length-i-1)
      if(index===1&&Math.abs(before.cell-run.cell)!==1&&Math.abs(before.cell-run.cell)!==7)crossed=true
      if(index===2&&run.cell===24){assert.equal(run.open,true);crossed=true}
    }
    if(index)assert.ok(crossed)
    else assert.equal(run.box,12)
    assert.equal(run.status,"won")
    assert.equal(run.total,totals[index])
    assert.equal(run.completed,index+1)
    assert.equal(stepV2(game,run,"D"),run)
  }
  const done=run
  run=selectLevelV2(game,run,0)
  run=follow(game,resetV2(game,run),"UD"+solutions[0])
  assert.equal(run.status,"won")
  assert.ok(run.score<1080)
  assert.equal(run.total,3260)
  assert.equal(run.completed,3)
  assert.equal(run.best[0],solutions[0])
  const raw=saveGameV2(game,done)
  const save=JSON.parse(raw)
  assert.throws(()=>restoreGameV2({...game,title:"Other"},raw),GameError)
  for(const change of [{score:1e6},{level:4},{version:1},{moves:done.moves+"R"},{best:["",solutions[1],""]},
    {best:["","",""]},{best:["U",solutions[1],solutions[2]]},{moves:"W"},{moves:"R".repeat(61)}])
    assert.throws(()=>restoreGameV2(game,JSON.stringify({...save,...change})),GameError)
})

test("V2 · compiled HTML graph matches the simulator for all reachable states on the reference boards",()=>{
  const {graphs}=compileGameV2(game)
  let run=startV2(game)
  for(const [i,graph] of graphs.entries()){
    run=selectLevelV2(game,run,i)
    const states=[run]
    for(const [nodeIndex,node] of graph.entries()){
      const current=states[nodeIndex]
      assert.ok(current)
      const [cell,mask,status,base,edges,box,open]=node
      const left=game.levels[i].turns-current.moves.length
      assert.equal(mask,0)
      assert.deepEqual([cell,box,open,status==="playing"&&!left?"lost":status,base+(status==="won"?left*10*game.difficulty:0)],
        [current.cell,current.box,current.open,current.status,current.score])
      for(const [d,edge] of edges.entries()){
        const next=stepV2(game,current,actions[d])
        if(edge<0) assert.equal(next,current)
        else {
          assert.notEqual(next,current)
          if(!states[edge])states[edge]=next
          assert.deepEqual([next.cell,next.box,next.open],[graph[edge][0],graph[edge][5],graph[edge][6]])
        }
      }
    }
    assert.equal(states.length,graph.length)
    run=follow(game,run,solutions[i])
  }
})

test("V2 · every language of the app, deterministic inert data, no network, clipboard, persistence or agent code",async()=>{
  for(const locale of Object.keys(engineLoaders)){
    await loadEngineLocale(locale)
    const w=wordsV2(locale)
    assert.equal(w.lang,locale)
    assert.ok(w.push&&w.portal&&w.switch&&w.next&&w.challenge&&w.complete)
    const html=exportAnyHtml(game,locale,3260)
    assert.equal(html,exportHtmlV2(game,locale,3260))
    assert.ok(html.includes('lang="'+locale+'"'))
    assert.ok(html.includes("default-src 'none'")&&html.includes("connect-src 'none'"))
    assert.doesNotMatch(html,/unsafe-eval|unsafe-inline|<iframe|<form|<script src=|localStorage|sessionStorage|clipboard|fetch\(|eval\(|new Function|innerHTML/i)
    for(const tag of ["script","style"]){
      const code=html.split("<"+tag+">")[1].split("</"+tag+">")[0]
      const hash=createHash("sha256").update(code).digest("base64")
      assert.ok(html.includes(tag+"-src 'sha256-"+hash+"'"))
    }
  }
  for(const target of [-1,3.2,3261,NaN,Infinity]) assert.throws(()=>exportAnyHtml(game,"ro",target),GameError)
  assert.equal(exportAnyHtml(examples[0],"ro"),exportHtml(examples[0],"ro"))
  assert.throws(()=>exportAnyHtml(examples[0],"ro",99999),GameError)
})

test("V2 · measured bounded search across five open crate levels",t=>{
  const five=parseGameV2(JSON.stringify(wide))
  const raw=JSON.stringify(five)
  const sample=(fn:()=>unknown)=>{
    for(let i=0;i<30;i++)fn()
    const ms=[]
    for(let i=0;i<200;i++){
      const before=performance.now()
      fn()
      ms.push(performance.now()-before)
    }
    ms.sort((a,b)=>a-b)
    return {p50:ms[99],p95:ms[189],max:ms[199]}
  }
  const ref=sample(()=>parseGameV2(JSON.stringify(game)))
  const hard=sample(()=>parseGameV2(raw))
  const search=sample(()=>solveV2(five,0))
  const trapped=structuredClone(five)
  trapped.levels[0].board.splice(0,2,"*#.....","#......")
  const result=inspectV2(trapped,0)
  assert.equal(result.route,null)
  assert.ok(result.visited>1000&&result.visited<=result.bound)
  assert.throws(()=>parseGameV2(JSON.stringify(trapped)),GameError)
  const unsolved=sample(()=>solveV2(trapped,0))
  const bytes=Buffer.byteLength(exportHtmlV2(five))
  t.diagnostic(JSON.stringify({referenceValidation:ref,fiveValidation:hard,individualSearch:search,unsolved,visited:result.visited,bytes}))
  for(const g of five.levels.map((_,i)=>inspectV2(five,i))) assert.ok(g.visited<=g.bound&&g.bound===2401)
  assert.ok(search.p95<5,"one search p95 below 5 ms")
  assert.ok(unsolved.p95<5,"unreachable level p95 below 5 ms")
  assert.ok(hard.p50<5,"five-level validation median below 5 ms")
})
