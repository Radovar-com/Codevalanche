import assert from "node:assert/strict"
import test from "node:test"
import { CHARGE } from "../../../components/arcade/bloomfall/contract.ts"
import type { BloomAction, GameState, BloomLevel } from "../../../components/arcade/bloomfall/contract.ts"
import { createGame, hint, play, status } from "../../../components/arcade/bloomfall/engine.ts"
import { plan } from "../../../components/arcade/bloomfall/engine-patterns.ts"
import { dailyLevel, levels } from "../../../components/arcade/bloomfall/campaign.ts"

// Offline measurements, never imported from the game. The guided player can see
// tiles and first-wave effects only. Unknown refills are not simulated ahead.
function guided(level: BloomLevel, state: GameState): BloomAction {
  if (state.energy < CHARGE) {
    const move = hint(level, state)
    assert.ok(move)
    return move
  }
  const targets = [...state.flies, ...state.ice]
  let best = -1
  let selected = -1
  for (let at = 0; at < state.board.length; at++) {
    const blast = plan(state.board.slice(), { type: "power", at })
    assert.ok(blast)
    const covered = targets.filter(i => blast.cells.has(i)).length
    const colors = [...blast.cells].filter(i => state.board[i]!.color === level.collect?.color).length
    const value = covered * 1000 + Math.min(state.left, colors) * 50 + blast.cells.size +
      (state.board[at]!.special !== "none" ? 2 : 0)
    if (value > best) {
      selected = at
      best = value
    }
  }
  return { type: "power", at: selected }
}

function run(level: BloomLevel, choose: (level: BloomLevel, state: GameState) => BloomAction) {
  let state = createGame(level)
  while (status(state) === "playing") {
    assert.ok(state.turn < 100, level.name)
    const turn = play(level, state, choose(level, state))
    assert.ok(turn, level.name)
    state = turn.state
  }
  return { won: status(state) === "won", spent: level.moves - state.moves }
}

const daily = Array.from({ length: 56 }, (_, i) =>
  dailyLevel(new Date(Date.UTC(2026, 8, 21 + i)).toISOString().slice(0, 10))
)
const groups = [...Array.from({ length: 5 }, (_, i) => levels.slice(8 * i, 8 * i + 8)), daily]

test("hints and visible Ninja effects can clear all 96 maps", t => {
  for (const group of groups) {
    let moves = 0
    for (const level of group) {
      const result = run(level, guided)
      assert.ok(result.won, level.name)
      moves += result.spent
    }
    t.diagnostic("chapter " + Math.ceil(group[0]!.id / 8) + " · " + moves + " paid moves over " + group.length + " boards")
  }
})
