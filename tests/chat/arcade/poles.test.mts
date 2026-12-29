import test from "node:test"
import assert from "node:assert/strict"
import { levels } from "../../../components/arcade/games/poles/levels.ts"
import { board, solve, step, won, type PolesDirection } from "../../../components/arcade/games/poles/logic.ts"
import { move, replay, restore, score, type PolesProgress } from "../../../components/arcade/games/poles/progress.ts"

const fresh = (): PolesProgress => ({ level: 0, path: "", best: [] })

test("Creator originals: all four positions and the exact missing tiles", () => {
  assert.deepEqual(levels.slice(0,3).map(b=>[
    b.start.sun, b.start.moon, b.sunGate, b.moonGate,
    [...b.tiles].flatMap((t,i)=>t==="#"?[i]:[])
  ]), [
    [24,29,7,15,[6,11,14,16,19]],
    [0,29,13,10,[3,7,9,16,18,20,26]],
    [12,17,2,27,[3,7,9,13,15,16,20,25]]
  ])
})

test("mirror, shared vertical, independent stop, no wrapping or collision, swap permitted", () => {
  const b = levels[0]
  assert.deepEqual(step(b,b.start,1), {sun:25,moon:28,stars:0})
  assert.deepEqual(step(b,b.start,2), {sun:18,moon:23,stars:0})
  assert.deepEqual(step(b,{...b.start,sun:25},2), {sun:25,moon:23,stars:0})
  assert.equal(step(b,b.start,0),b.start)
  const clash = {sun:24,moon:26,stars:0}
  assert.equal(step(b,clash,1),clash)
  assert.deepEqual(step(b,{...clash,moon:25},1),{sun:25,moon:24,stars:0})
  assert.equal(won(b,{...b.start,sun:7}),false)
  assert.equal(won(b,{sun:15,moon:7,stars:0}),false)
})

test("every level has a shortest route, replayable one step at a time through the production save format", () => {
  const par = [5,8,11,8,9,10,11,12,13,14,7,9,10,12,13,12,14,15,16,17,7,8,10,11,12,13,14,15,16,17,10,11,12,14,15,16,17,18,19,21]
  assert.equal(levels.length,par.length)
  assert.equal(new Set(levels.map(b=>b.tiles)).size,par.length)
  let state = fresh()
  for (const [level,b] of levels.entries()) {
    assert.match(b.tiles,/^[.smSM#*o|]{30}$/)
    for (const c of "smSM") assert.equal(b.tiles.split(c).length,2)
    assert.ok([0,2].includes(b.portals.length))
    assert.ok(b.stars.length<=2)
    const route = solve(b)
    assert.ok(route)
    assert.equal(route.length,par[level])
    state = {...state,level,path:""}
    for (const d of route) {
      const prev = state
      state = move(prev,Number(d) as PolesDirection)
      assert.notEqual(prev,state)
      assert.equal(state.path.slice(0,-1),prev.path)
      assert.deepEqual(restore(JSON.stringify(state)),state)
    }
    assert.ok(won(b,replay(level,state.path)!))
    assert.equal(state.best[level],route)
    assert.equal(move(state,0),state)
    assert.ok(score(level,route.length,par[level])>score(level,route.length+1,par[level]))
    // Removing a portal/bridge as a possible through-route costs steps or breaks the solution.
    for (const tile of ["o","|"]) if (b.tiles.includes(tile)) {
      const bypass = solve(board(b.tiles.replaceAll(tile,"#")))
      assert.ok(!bypass || bypass.length > par[level])
    }
    if (b.stars.length) assert.ok(solve(board(b.tiles.replaceAll("*",".")))!.length<par[level])
  }
})

test("stars unlock bridges on the following command and portals only fire on entry", () => {
  const b=board("s*..|m .o.... ...o.. ...... SM....")
  assert.deepEqual(step(b,b.start,1),{sun:1,moon:5,stars:1})
  assert.deepEqual(step(b,{sun:1,moon:5,stars:1},1),{sun:2,moon:4,stars:1})
  assert.deepEqual(step(b,{sun:1,moon:5,stars:1},3),{sun:15,moon:11,stars:1})
  assert.equal(won(b,{sun:24,moon:25,stars:0}),false)
  assert.equal(won(b,{sun:24,moon:25,stars:1}),true)
})

test("invalid, blocked, post-win or invented progress never unlocks a level", () => {
  for (const s of [null,"{",JSON.stringify({best:["111"],level:39,path:"0"}),JSON.stringify({best:[null],level:-1,path:"x"})])
    assert.deepEqual(restore(s),fresh())
  const path = solve(levels[0])!
  assert.equal(replay(0,path+"1"),null)
  assert.deepEqual(restore(JSON.stringify({best:[path,"0"],level:9,path:"-"})),{best:[path],level:1,path:""})
})
