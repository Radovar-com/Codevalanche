import test from "node:test"
import assert from "node:assert/strict"
import { allowance, begin, center, play, restore, save, stages } from "../../../components/arcade/games/bubbles/grove.ts"

const fresh = () => ({ level: 0, best: stages.map(() => 0), game: begin(0) })

// Aim in degrees from vertical. An x exchanges the two colors before firing.
const routes = [
  "-25 8x 3 8",
  "0x -1x -4 -33x 33x 4x",
  "-55 -20x 14x 16 14 -14x -16",
  "-35 0 -53x -16x 0x 16",
  "-25x 43x 0x 0x 33 -22x -11 -16 11 16",
  "-41 0 11x 0 46 16",
  "-6 8 60x -29x 0x -4 -16x 29 4x 16",
  "-23 -18x -45 -19 -60x -22x 18x 22x 0x 0 -4 4",
  "27 -1 -27 0x -7x -28 28x -14x -16x 29 41x -50x -8x 8x 17 0 -3",
]
test("all nine groves can be cleared, including bank shots, swaps and drops", () => {
  const best = fresh().best
  let banks = 0
  let drops = 0
  stages.forEach((rows,level) => {
    rows.forEach((r,i) => assert.equal(r.length, 9-i%2))
    let game = begin(level)
    for (const spec of routes[level].split(" ")) {
      assert.equal(game.status, "playing")
      const angle = parseInt(spec,10)
      const swap = spec.endsWith("x")
      const shot = play(level,game,[angle,swap])
      assert.equal(game.board[shot.id],null)
      assert.equal(shot.color,swap ? game.next : game.current)
      assert.deepEqual(shot.path.at(-1),center(shot.id))
      banks += Number(shot.path.length > 3)
      drops += shot.dropped.length
      game = shot.game
      if (game.status === "won") best[level] = game.points
      assert.deepEqual(restore(save({level,best,game})),{level,best,game})
    }
    assert.equal(game.status,"won")
    assert.ok(game.board.every(c => c === null))
    assert.ok(game.moves.length <= allowance[level])
  })
  assert.ok(banks && drops)
})

type Board = ReturnType<typeof begin>["board"]
function rowsOf(rows: string[]): Board {
  const board: Board = begin(0).board.map(() => null)
  rows.forEach((row, i) => [...row].forEach((ch, j) => { if (ch !== ".") board[i * 9 + j] = ch.charCodeAt(0) - 97 }))
  return board
}
/** Fires the color at the first angle that lands in the wanted socket. */
function land(board: Board, id: number, color: number) {
  for (let angle = -68; angle <= 68; angle++) {
    const turn = play(0, { ...begin(0), board, current: color }, [angle, false])
    if (turn.id === id) return turn
  }
  throw new Error("No shot reaches socket " + id)
}

test("hex adjacency, minimum chain size and ceiling support", () => {
  const board = rowsOf(["aa......b","b......b"])
  assert.equal(land(board, 16+9, 0).popped.length,0)
  const hit = land(board, 2, 0)
  assert.equal(hit.popped.length,3)
  assert.deepEqual(hit.dropped,[9])
  assert.equal(hit.game.board[16],1)
  assert.equal(board[2],null)
})

test("every initial angle has a legal socket, walls reflect, low misses lose", () => {
  for (const level of stages.keys()) {
    const start = begin(level)
    for (let a=-68;a<=68;a++) {
      const {id,path} = play(level,start,[a,false])
      assert.equal(start.board[id],null)
      assert.ok(path.every(p => p.x >= 36-1e-8 && p.x <= 324+1e-8))
    }
  }
  assert.ok(play(0,{ ...begin(0), board: rowsOf([]) },[68,false]).path.length >= 5)
  let game = begin(0)
  while (game.status === "playing") game = play(0,game,[0,false]).game
  assert.equal(game.status,"lost")
  assert.deepEqual(restore(save({...fresh(),game})).game,game)
})

test("invalid progress cannot unlock later groves or replay illegal shots", () => {
  const data = JSON.parse(save(fresh()))
  for (const change of [{level:8}, {moves:[[0,1]]}, {moves:[[69,true]]},
    {best:[123,...data.best.slice(1)]}, {moves:Array(17).fill([0,true])}]) {
    assert.deepEqual(restore(JSON.stringify({...data,...change})),fresh())
  }
  assert.deepEqual(restore("{"),fresh())
})