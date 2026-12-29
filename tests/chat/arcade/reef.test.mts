import test from "node:test"
import assert from "node:assert/strict"
import { form, hint, levels, play, preview, replay, restore, start, stuck, type ReefMove } from "../../../components/arcade/games/reef/engine.ts"

const dive = (level = 1) => replay(level, [])!

test("Reef · every dive can finish in budget and replay its exact inputs",()=>{
  const best:number[]=[]
  for(let level=1;level<=levels;level++){
    let s=dive(level)
    const moves:ReefMove[]=[]
    while(!s.end){
      const m=hint(s)
      assert.ok(m)
      moves.push(m)
      s=play(s,m)!
    }
    assert.equal(s.end,"won",String(level))
    assert.ok(s.used<=s.limit)
    assert.equal(s.chests.length,0)
    assert.equal(hint(s),null)
    assert.equal(play(s,"mix"),null)
    assert.deepEqual(replay(level,moves),s)
    best.push(s.score)
    const log={...start(level,best),moves,slot:s.tray.findIndex(v=>v>=0)}
    assert.deepEqual(restore(JSON.stringify(log)),log)
  }
})
test("Reef · first hint clears chest, rotations preserve shape area, invalid inputs do nothing",()=>{
  const s=dive()
  for(let i=0;i<11;i++){
    for(let turn=0;turn<4;turn++){
      const {cells,w,h}=form(i,turn)
      assert.equal(cells.length,form(i,0).cells.length)
      assert.ok(cells.every(([x,y])=>x>=0 && x<w && y>=0 && y<h))
    }
  }
  assert.deepEqual(preview(s,0,0,24).ids,[23,24,25])
  assert.equal(play(s,{slot:0,rotation:0,at:0}),null)
  const next=play(s,hint(s)!)!
  assert.equal(next.score,365)
  assert.deepEqual(next.chests,[7,39])
  assert.equal(play(next,{slot:0,rotation:0,at:24}),null)
  assert.deepEqual(s,dive())
})
test("Reef · simultaneous cross clears centre once, chains and last-turn victory precede defeat",()=>{
  const grid=Array<number>(49).fill(-1)
  for(let i=0;i<7;i++) grid[i+21]=grid[i*7+3]=0
  grid[24]=-1
  const s={...dive(),grid,chests:[22,3],combo:1,tray:[7,1,1],limit:1}
  const move={slot:0,at:24,rotation:0}
  const win=play(s,move)!
  assert.equal(win.cleared.length,13)
  assert.equal(win.end,"won")
  assert.equal(win.score,5+400*2+500+19*30)
  assert.equal(play({...s,chests:[0],grid:grid.map((v,i)=>i===0?1:v)},move)?.end,"lost")
})
test("Reef · the rescue single works even if no normal shape fits",()=>{
  const s={...dive(),grid:Array.from({length:49},(_,i)=>i%2?-1:1)}
  assert.ok(stuck(s))
  assert.equal(hint(s),"mix")
  const next=play(s,"mix")!
  assert.equal(next.used,0)
  assert.equal(stuck(next),false)
  assert.equal(play(next,"mix"),null)
})
test("Reef · restore rejects illegal history, impossible slots and locked levels",()=>{
  for(const bad of [{slot:4},{level:13},{level:2},{turns:[1,9,0]},{best:[-1]},
    {moves:["mix","mix"]},{moves:[null]},{moves:[{slot:0,at:0,rotation:0}]},{moves:[{slot:2,at:9,rotation:-1}]}]){
    assert.deepEqual(restore(JSON.stringify({...start(),...bad})),start())
  }
  assert.deepEqual(restore("{"),start())
})
