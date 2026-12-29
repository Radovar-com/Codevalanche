import test from "node:test"
import assert from "node:assert/strict"
import { advance, directions, encode, newRun, restore, slide, spec, type ReactorDirection } from "../../../components/arcade/games/merge/reactor.ts"

const start = (level: number, seed: number) => newRun(level, 0, seed).state
const play = (state: ReturnType<typeof start>, action: ReactorDirection | "undo") => advance({ ...newRun(), state }, action).state

test("Merge Reactor • paired waves, direction priority and chain bonus", () => {
  const grid = [2,2,4,8, 2,2,2,2, 4,4,4,0, 0,0,0,0]
  const move = slide(grid,"left")
  assert.deepEqual(move.grid,[16,0,0,0, 8,0,0,0, 8,4,0,0, 0,0,0,0])
  assert.deepEqual(move.destinations.slice(0,4),[0,0,0,0])
  assert.equal(move.score,4+8*2+16*3+4+4+8*2+8)
  assert.equal(move.depth,3)
  assert.equal(move.merges,7)
  assert.deepEqual(slide(grid,"right").grid.slice(8,12),[0,0,4,8])
  assert.equal(slide(move.grid,"left").changed,false)
  const next = play({ ...start(1,1), grid },"left")
  assert.equal(next.grid[next.spawn],8)
})

test("Merge Reactor • mass conservation in all directions with gaps", () => {
  const total = (a: number[]) => a.reduce((x,y)=>x+y,0)
  for (let i=0;i<256;i++) {
    const row = Array.from({length:4},(_,j)=>[0,2,4,8][(i >> (2*j)) & 3])
    for (const dir of directions) {
      const grid = Array<number>(16).fill(0)
      row.forEach((v,j)=>{ grid[j * (dir === "up" || dir === "down" ? 4 : 1)] = v })
      const out = slide(grid,dir)
      assert.equal(total(out.grid),total(grid))
      assert.equal(slide(out.grid,dir).changed,false)
    }
  }
})

test("Merge Reactor • no cost for a blocked swipe and deterministic one-shot undo", () => {
  const base = start(1,123)
  const fixed = { ...base, grid: slide(base.grid,"left").grid }
  assert.equal(play(fixed,"left"),fixed)
  const up = play(base,"up")
  const undone = play(up,"undo")
  assert.deepEqual(undone.grid,base.grid)
  assert.equal(undone.turns,base.turns)
  assert.equal(undone.seed,base.seed)
  const redo = play(undone,"up")
  assert.deepEqual(redo.grid,up.grid)
  assert.equal(play(redo,"undo"),redo)
})

test("Merge Reactor • eight solvable levels with save and resume after each swipe", () => {
  const codes: Record<string,ReactorDirection> = { u:"up",l:"left",d:"down",r:"right" }
  const paths = ["ullululul","lululudrdl","lllulrdlul","luululdrdl","uulululu","lululldl","luldurldur","luluulldru"]
  for (const [i,path] of paths.entries()) {
    let run = newRun(i+1,0,123)
    if (!i) {
      run = advance(advance(run,"up"),"undo")
      assert.deepEqual(restore(encode(run)),run)
    }
    for (const code of path) {
      const next = advance(run,codes[code])
      assert.notEqual(next,run)
      run = next
      assert.deepEqual(restore(encode(run)),run)
    }
    assert.equal(run.state.phase,"won","Level "+(i+1))
    assert.equal(Math.max(...run.state.grid),spec(i+1).target)
    assert.equal(advance(run,"undo"),run)
    assert.equal(advance(run,"left"),run)
  }
})

test("Merge Reactor • no moves left, blocked board, corrupt saves", () => {
  const s = start(1,123)
  assert.equal(play({...s,turns:1},"up").phase,"lost")
  const grid = [4,2,4,0, 4,2,4,2, 2,4,2,4, 4,2,4,2]
  assert.equal(play({...s,grid},"right").phase,"lost")
  const valid = JSON.parse(encode(newRun(2,80,123)))
  for (const raw of ["{",null,...[{level:9},{seed:1.5},{best:999999},{moves:"4"},{moves:"0".repeat(27)}].map(v=>JSON.stringify({...valid,...v}))]) {
    const run = restore(raw)
    assert.equal(run.state.level,1)
    assert.equal(run.best,0)
  }
})


