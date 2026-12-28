import test from "node:test"
import assert from "node:assert/strict"
import { aim, fresh, hint, levels, origin, position, range, replay, restore, shoot, sky, trace } from "../../../components/arcade/games/supernova/engine.ts"

const start = (level = 1) => replay(level, [])!
const limit = 72

test("Supernova · each sector has a verified route, including shields and both planets",()=>{
  const best:number[]=[]
  for(let level=1;level<=levels;level++){
    const angles:number[]=[]
    let run=start(level)
    while(!run.end){
      const a=hint(run)
      assert.notEqual(a,null,`sector ${level}`)
      angles.push(a!)
      run=shoot(run,a!)!
    }
    assert.equal(run.end,"won")
    assert.equal(shoot(run,0),null)
    assert.equal(hint(run),null)
    assert.deepEqual(replay(level,angles),run)
    best.push(run.score)
    const log={...fresh(level,best),angles}
    assert.deepEqual(restore(JSON.stringify(log)),log)
    assert.deepEqual(restore(JSON.stringify({...log,flying:true})),fresh())
  }
})
test("Supernova · all discrete trajectories stay inside walls, reflect, and count a star at most once",()=>{
  for(let l=1;l<=levels;l++){
    const field=sky(l)
    for(let a=-limit;a<=limit;a++){
      const path=trace(field,a)
      assert.equal(new Set(path.hits.map(h=>h.id)).size,path.hits.length)
      assert.ok(path.hits.every((h,i)=>!i || path.hits[i-1].distance<=h.distance))
      assert.ok(Math.abs(path.vertices.at(-1)!.distance-range)<1e-6)
      assert.deepEqual(position(path,0),origin)
      for(let d=0;d<=range;d+=5){
        const {x,y}=position(path,d)
        assert.ok(x>=6.999 && x<=313.001 && y>=6.999 && y<=251.001)
        for(const p of field.planets) assert.ok(Math.hypot(x-p.x,y-p.y)>=p.radius+5.999)
      }
    }
  }
  assert.equal(aim(160,0),0)
  assert.equal(aim(319,245),limit)
  assert.equal(aim(1,245),-limit)
})
test("Supernova · centre impact reverses, repeated passes only strip one layer per shot",()=>{
  const field={shots:5,planets:[{x:160,y:100,radius:20}],stars:[{x:160,y:170,shield:true}]}
  const p=trace(field,0)
  assert.equal(p.vertices[1].y,126)
  assert.equal(p.vertices[2].y,251)
  assert.equal(p.hits.length,1)
  const s=start(4)
  const a=Array.from({length:145},(_,i)=>i-72).find(v=>trace(sky(4),v).hits.some(h=>h.id===0))!
  const next=shoot(s,a)!
  assert.equal(next.hp[0],1)
  assert.equal(shoot(next,a)?.hp[0],0)
})
test("Supernova · chain scoring, exhausted launches and invalid inputs",()=>{
  const s=start()
  const next=shoot(s,18)!
  assert.equal(next.combo,3)
  assert.equal(next.score,600)
  assert.equal(shoot(next,18)?.score,600)
  assert.equal(replay(1,[18,18,18,18,18])?.end,"lost")
  assert.equal(replay(1,[18,18,18,18,18,18]),null)
  for(const angle of [1.1,NaN,73,-73]) assert.equal(shoot(s,angle),null)
})
test("Supernova · restore in flight and reject corrupted progress",()=>{
  const valid={...fresh(),angles:[0],flying:true}
  assert.deepEqual(restore(JSON.stringify(valid)),valid)
  for(const change of [{level:2},{best:[-1]},{angles:[null]},{angle:73},{flying:"yes"},{angles:Array(6).fill(0)}]){
    assert.deepEqual(restore(JSON.stringify({...valid,...change})),fresh())
  }
  assert.deepEqual(restore("bad"),fresh())
})
