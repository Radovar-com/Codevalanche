import { engineLoaders } from "../../../lib/localization/arcade/loaders.ts"
import { textDirection } from "../../../lib/localization/arcade/language.ts"
import {test} from "node:test"
import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import {
  actions, compileGame, examples, exportHtml, GameError, parseGame, rays, restoreGame, saveGame, solve, start, step,
  type CraftedAction, type GameSpec,
} from "../../../components/arcade/workshop/engine.ts"
import {loadEngineLocale,words} from "../../../components/arcade/workshop/engine-locale.ts"

const paths = ["LLDRRDDUUURRULULUL","RULURULDRUR","RRWRRRRUUWUUUU"]
const expected = [740,1220,1320]
const parse = (overrides:object) => parseGame(JSON.stringify({...examples[0],...overrides}))

test("Workshop engine · all three original boards solve with an exact score, deterministic resume and no post-win action", () => {
  for (const [i,spec] of examples.entries()) {
    const game = parseGame(JSON.stringify(spec))
    assert.deepEqual(game,spec)
    assert.equal(solve(game),paths[i])
    let s = start(game)
    for (const a of paths[i]) {
      const after = step(game,s,a as CraftedAction)
      assert.notEqual(after,s)
      s = restoreGame(game,saveGame(game,after))
      assert.deepEqual(s,after)
    }
    assert.equal(s.status,"won")
    assert.equal(s.score,expected[i])
    assert.equal(step(game,s,"U"),s)
    const exact = parse({...game,turns:paths[i].length})
    let final = start(exact)
    for (const a of paths[i]) final = step(exact,final,a as CraftedAction)
    assert.equal(final.status,"won")
    assert.throws(()=>parse({...exact,turns:exact.turns-1}),/unsolved/)
  }
})

test("Workshop engine · genuinely different rules, blocked moves, hazards and timeouts",()=>{
  const [collect,puzzle,avoid] = examples
  const p = start(puzzle)
  assert.equal(step(puzzle,p,"L"),p)
  assert.equal(step(puzzle,p,"R").cell,48)
  assert.equal(step(puzzle,p,"R").mask,4)
  assert.equal(step(puzzle,p,"W"),p)
  assert.equal(step(collect,start(collect),"U").status,"lost")
  const waiting = step(avoid,start(avoid),"W")
  assert.equal(waiting.cell,start(avoid).cell)
  assert.equal(waiting.moves,"W")
  assert.notDeepEqual(rays(avoid,0),rays(avoid,1))
  assert.equal(step(avoid,waiting,"W").status,"lost")
  const short = parse({turns:3, board:["@..*...",".......",".......",".......",".......",".......","......."]})
  const loss = [..."DDD"].reduce(s => step(short,s,"D"),start(short))
  assert.equal(loss.status,"lost")
  assert.equal(step(short,loss,"R"),loss)
  assert.equal(parse({title:"猫と星",avatar:"fox",theme:"space",difficulty:3,turns:18}).avatar,"fox")
})

test("Workshop engine · invalid or hostile data never supplies executable markup, URLs, nested config, impossible layouts or injected fields",()=>{
  for (const raw of ["", "{}", "[]", "true", "null", "x".repeat(4097), "猫".repeat(1400),
    "import('other')", '{"__proto__":{}}', JSON.stringify(examples[0]).replace("{", '{"version":1,'),
    JSON.stringify(examples[0]).replace("{", '{"ver\\u0073ion":1,')]) {
    assert.throws(()=>parseGame(raw), GameError)
  }
  for(const bad of [
    {title:"</template><script>unexpected()</script>"},{title:'<img src=x>'},{title:"abc\u202edoc"},
    {title:"."},{title:"unreal".repeat(20)},{title:[]},{version:2},{version:"1"},{turns:0},{turns:61},{turns:3.1},
    {difficulty:4},{difficulty:"2"},{mechanic:"run"},{theme:"__proto__"},{avatar:"https://invalid.test/a.svg"},
    {colors:["#000000","#ffffff","#ffffff"]},{colors:["#000000","#222222","url(https://invalid.test/)"]},
    {board:"@......"},{board:examples[0].board.slice(1)},{board:[".......",".......",".......",".......",".......",".......","......."]},
    {board:["@#*....","##.....",".......",".......",".......",".......","......."]},
    {board:["@@.....","##.....",".......",".......",".......",".......","...*..."]},
    {board:["@******",".......",".......",".......",".......",".......","......."]},
    {board:["@..*..E",".......",".......",".......",".......",".......","......."]},
    {board:["@..*...","!!!!!!!","!!!!!!!",".......",".......",".......","......."]},
    {mechanic:"puzzle"},{mechanic:"avoid"},{code:"alert(1)"},{constructor:"x"},{sprite:"data:image/png;base64,abc"},
  ]) {
    assert.throws(()=>parse(bad),GameError)
    assert.throws(()=>exportHtml({...examples[0],...bad} as GameSpec),GameError)
  }
})

test("Workshop engine · a save is tied to one game and every recorded action must replay",()=>{
  const game = parse({})
  const saved = saveGame(game,step(game,start(game),"L"))
  assert.equal(restoreGame(game,saved).moves,"L")
  assert.equal(restoreGame(examples[0],saved).moves,"L")
  assert.throws(()=>restoreGame(examples[1],saved),GameError)
  const data = JSON.parse(saved)
  for(const invalid of [{score:1},{version:0},{moves:"W"},{moves:"L!".repeat(35)},{moves:"UUDD"},{moves:paths[0]+"L"}])
    assert.throws(()=>restoreGame(game,JSON.stringify({...data,...invalid})),GameError)
})

test("Workshop export · compact transition table follows the same simulator for every reachable test command",()=>{
  for(const game of examples){
    const {nodes}=compileGame(game)
    assert.ok(nodes.length < 4096)
    for(const trial of [paths[examples.indexOf(game)], ...Array.from({length:90},(_,k)=>
      Array.from({length:game.turns},(_,i)=>actions[(k*k+17*i+i*i+Math.floor(k/3)*i)%actions.length]).join(""))]){
      let state=start(game), node=0
      for(const token of trial){
        const d=actions.indexOf(token as CraftedAction)
        const target=nodes[node][4][d]
        const after=step(game,state,token as CraftedAction)
        if(target<0) assert.equal(after,state)
        else node=target
        state=after
        const [cell, mask, phase, points] = nodes[node]
        const left=game.turns-state.moves.length
        const score=points+(phase==="won"?left*10*game.difficulty:0)
        assert.deepEqual([cell,mask,phase==="playing"&&!left?"lost":phase,score],[state.cell,state.mask,state.status,state.score])
        if(state.status!=="playing")break
      }
    }
  }
})

test("Workshop export · every language of the app, deterministic single document, fixed CSP hashes",async()=>{
  const languages=Object.keys(engineLoaders)
  for(const lang of languages){
    await loadEngineLocale(lang)
    const text=words(lang)
    assert.equal(text.lang,lang)
    assert.equal(text.dir,textDirection(lang))
    assert.ok(text.arrows.every(Boolean) && text.won && text.turns)
    const html=exportHtml(examples[1],lang)
    assert.equal(html,exportHtml(examples[1],lang))
    assert.ok(html.includes('lang="'+lang+'"'))
    assert.ok(html.includes("default-src 'none'")&&html.includes("connect-src 'none'"))
    assert.doesNotMatch(html,/unsafe-eval|unsafe-inline|<iframe|<form|<script src=/i)
    for(const tag of ["script","style"]){
      const code=html.split("<"+tag+">")[1].split("</"+tag+">")[0]
      const hash=createHash("sha256").update(code).digest("base64")
      assert.ok(html.includes(tag+"-src 'sha256-"+hash+"'"))
    }
  }
  assert.equal(words("xx").lang,"en")
})
