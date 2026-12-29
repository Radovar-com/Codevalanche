import assert from "node:assert/strict"
import test from "node:test"
import { CELL_COUNT, CHARGE, SIZE } from "../../../components/arcade/bloomfall/contract.ts"
import type { BloomAction, GameState, BloomLevel, BloomPiece, Special } from "../../../components/arcade/bloomfall/contract.ts"
import { createGame, hint, play, status } from "../../../components/arcade/bloomfall/engine.ts"

const base: BloomLevel = {
  id: 1, seed: 1, name: "Meadow", moves: 10, flies: [48], ice: [], collect: null, par: 5,
}

const swap = (a: number, b: number): BloomAction => ({ type: "swap", a, b })
const power = (at: number): BloomAction => ({ type: "power", at })

function latin(): BloomPiece[] {
  return Array.from({ length: CELL_COUNT }, (_, i) => ({
    color: (Math.floor(i / SIZE) + i % SIZE) % 5,
    special: "none",
  }))
}

function fixed(): GameState {
  return { ...createGame(base), board: latin() }
}

// Independent check by every possible consecutive triple, including at the edges.
function triples(board: BloomPiece[]) {
  for (let i = 0; i < CELL_COUNT; i++) {
    for (const step of [1, SIZE]) {
      if (step === 1 && i % SIZE >= SIZE - 2) continue
      if (i + 2 * step >= CELL_COUNT) continue
      if (board[i].color === board[i + step].color && board[i].color === board[i + 2 * step].color) return true
    }
  }
  return false
}

function deepFreeze(state: GameState) {
  state.board.forEach(v => Object.freeze(v))
  Object.freeze(state.board)
  Object.freeze(state.flies)
  Object.freeze(state.ice)
  return Object.freeze(state)
}

test("all starting boards are stable, and legal swaps exactly match a brute-force detector", () => {
  for (let seed = -12; seed < 180; seed++) {
    const level = { ...base, seed }
    const s = deepFreeze(createGame(level))
    assert.equal(s.board.length, CELL_COUNT)
    assert.equal(triples(s.board), false)
    const expected: BloomAction[] = []
    const accepted: BloomAction[] = []
    for (let a = 0; a < CELL_COUNT; a++) {
      for (const b of [a + 1, a + SIZE]) {
        if (b >= CELL_COUNT || (b === a + 1 && b % SIZE === 0)) continue
        const shifted = s.board.slice()
        shifted[a] = s.board[b]
        shifted[b] = s.board[a]
        if (triples(shifted)) expected.push(swap(a, b))
        if (play(level, s, swap(a, b))) accepted.push(swap(a, b))
      }
    }
    assert.ok(expected.length > 0)
    assert.deepEqual(accepted, expected)
    const tip = hint(level, s)
    assert.ok(tip && tip.type === "swap")
    assert.ok(play(level, s, tip))
    assert.ok(play(level, s, swap(tip.b, tip.a)))
    assert.deepEqual(createGame(level), s)
  }
})

test("invalid inputs do not mutate a checkpoint, score or consume moves", () => {
  const s = deepFreeze(createGame(base))
  for (const action of [swap(-1, 0), swap(48, 49), swap(6, 7), swap(0, 0), swap(3, 5), swap(0.5, 1.5),
    swap(0, Number.NaN), power(24)]) {
    assert.equal(play(base, s, action), null)
  }
  assert.equal(play(base, fixed(), swap(0, 1)), null)
  for (const cell of [-1, 2.5, Number.NaN, 49]) assert.equal(play(base, { ...s, energy: CHARGE }, power(cell)), null)
  assert.deepEqual(s, createGame(base))
})

test("a four, five, intersection and independent runs have distinct births", () => {
  const fixtures: [number, number, number, Special[]][] = [
    [1, 1, 8, []], [1, 9, 10, ["column"]], [1, 9, 16, ["row"]],
    [1, 2, 9, ["nova"]], [15, 33, 34, ["prism"]],
    [101, 33, 34, ["column", "column"]], [139, 30, 37, ["nova", "row"]],
  ]
  for (const [seed, a, b, expected] of fixtures) {
    const level = { ...base, seed }
    const tx = play(level, deepFreeze(createGame(level)), swap(a, b))
    assert.ok(tx)
    const specials = tx.waves[0].after.board.filter(p => p.special !== "none").map(p => p.special)
    assert.deepEqual(specials.sort(), expected)
    assert.equal(tx.state.moves, base.moves - 1)
    assert.equal(tx.state.turn, 1)
    assert.equal(triples(tx.state.board), false)
  }
})

test("special pairs combine without a match and crossed effects never double count a tile", () => {
  const cases: [Special, Special, number][] = [
    ["row", "row", 13], ["column", "row", 13], ["row", "nova", 33],
    ["nova", "nova", 25], ["prism", "none", 12], ["prism", "row", 49], ["prism", "prism", 49],
  ]
  for (const [left, right, expected] of cases) {
    const s = fixed()
    s.board[23].special = left
    s.board[24].special = right
    const turn = play(base, deepFreeze(s), swap(23, 24))
    assert.ok(turn)
    const burst = turn.waves[0]
    assert.equal(burst.cleared.length, expected)
    assert.equal(new Set(burst.cleared).size, expected)
    assert.equal(burst.board[24].special, left)
    assert.equal(burst.board[23].special, right)
  }
})

test("companion consumes charge rather than a move, with a different effect per special", () => {
  const cases: [Special, number][] = [["none", 13], ["row", 21], ["column", 21], ["nova", 25], ["prism", 23]]
  for (const [special, expected] of cases) {
    const s = fixed()
    s.board[24].special = special
    s.energy = CHARGE
    const turn = play(base, deepFreeze(s), power(24))
    assert.ok(turn)
    assert.equal(turn.waves[0].cleared.length, expected)
    assert.equal(turn.waves[0].after.energy, 0)
    assert.equal(turn.state.moves, base.moves)
    assert.equal(turn.state.turn, 1)
    const later = turn.waves.slice(1).reduce((n, w) => n + w.cleared.length, 0)
    assert.equal(turn.state.energy, Math.min(CHARGE, later))
  }
})

test("edge-clipped explosions activate other specials recursively", () => {
  const s = fixed()
  s.energy = CHARGE
  s.board[0].special = "nova"
  const first = play(base, s, power(0))
  assert.ok(first)
  assert.deepEqual(first.waves[0].cleared, [0, 1, 2, 7, 8, 9, 14, 15, 16])
  s.board[2].special = "row"
  s.board[6].special = "column"
  const chain = play(base, s, power(0))
  assert.ok(chain)
  assert.equal(chain.waves[0].cleared.length, 19)
  assert.deepEqual(chain.waves[0].released, [48])
})

test("the last move can finish all three goals and locks the outcome", () => {
  const level: BloomLevel = { ...base, moves: 1, flies: [8, 15], ice: [15, 22], collect: { color: 0, count: 2 } }
  level.collect = { color: createGame(level).board[1].color, count: 2 }
  const tx = play(level, createGame(level), swap(1, 8))
  assert.ok(tx)
  assert.deepEqual(tx.waves[0].released, [8, 15])
  assert.deepEqual(tx.waves[0].thawed, [15, 22])
  assert.equal(tx.waves[0].after.left, 0)
  assert.equal(tx.state.moves, 0)
  assert.equal(status(tx.state), "won")
  const failed: BloomLevel = { ...level, collect: { color: 1, count: 100 } }
  const loss = play(failed, createGame(failed), swap(1, 8))
  assert.ok(loss)
  assert.equal(status(loss.state), "lost")
  for (const state of [tx.state, loss.state]) {
    assert.equal(hint(level, state), null)
    assert.equal(play(level, state, swap(1, 8)), null)
    assert.equal(play(level, { ...state, energy: CHARGE }, power(24)), null)
  }
})

test("a dead board reshuffles without spending another move or losing pieces", () => {
  const s = fixed()
  assert.equal(hint(base, s), null)
  // Seed 12 refills the top three holes to leave a dead Latin pattern.
  s.seed = 12
  const top = [0, 0, 3, 0]
  top.forEach((value, i) => { s.board[i].color = value })
  assert.equal(triples(s.board), false)
  const tx = play(base, deepFreeze(s), swap(2, 3))
  assert.ok(tx?.shuffled)
  assert.equal(tx.waves.length, 1)
  assert.equal(tx.state.turn, 1)
  assert.equal(tx.state.moves, base.moves - 1)
  assert.equal(triples(tx.state.board), false)
  assert.ok(hint(base, tx.state))
  assert.equal(tx.state.score, 30)
  assert.deepEqual(tx.state.flies, [48])
  assert.deepEqual(tx.state.board.map(i => i.color).sort(), latin().map(i => i.color).sort())
  assert.deepEqual(tx.state, tx.waves[0].after)
})

test("a serialized checkpoint reproduces all subsequent animation frames and bonuses", () => {
  let total = 0
  let victories = 0
  for (let seed = 0; seed < 72; seed++) {
    const level: BloomLevel = {
      ...base, seed, flies: [1, 16, 20], ice: [39, 43], collect: { color: seed % 5, count: 6 },
    }
    let previous = createGame(level)
    for (let step = 0; step < 32 && status(previous) === "playing"; step++) {
      const action = previous.energy >= CHARGE ? power(previous.flies[0] ?? previous.ice[0] ?? 24) : hint(level, previous)
      assert.ok(action)
      const tx = play(level, deepFreeze(previous), action)
      assert.ok(tx)
      assert.deepEqual(tx, play(level, JSON.parse(JSON.stringify(previous)), action))
      let points = previous.score
      tx.waves.forEach((wave, i) => {
        if (i > 0) assert.deepEqual(wave.board, tx.waves[i - 1].after.board)
        points += wave.cleared.length * 10 * Math.min(i + 1, 5) + wave.released.length * 60 + wave.thawed.length * 30
      })
      if (status(tx.state) === "won") {
        points += tx.state.moves * 100
        victories++
      }
      assert.equal(tx.state.score, points)
      assert.equal(tx.state.turn, previous.turn + 1)
      assert.ok(tx.state.energy <= CHARGE)
      assert.ok(tx.state.energy >= 0)
      assert.ok(tx.state.board.every(v => Number.isInteger(v.color) && v.color >= 0 && v.color < 5))
      assert.equal(tx.state.board.length, CELL_COUNT)
      assert.equal(triples(tx.state.board), false)
      previous = tx.state
      total++
    }
    assert.notEqual(status(previous), "playing")
  }
  assert.ok(total > 200 && victories > 0)
})

