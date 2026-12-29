import assert from "node:assert/strict"
import test from "node:test"
import { exampleV2, parseAnyGame } from "../../../lib/arcade/engine/index.ts"
import { turnBoard } from "../../../components/arcade/workshop/boardTurn.ts"

test("a quarter turn goes to the right and a mirror swaps left with right", () => {
  assert.deepEqual(turnBoard(["ab", "cd"], "rotate"), ["ca", "db"])
  assert.deepEqual(turnBoard(["ab", "cd"], "flip"), ["ba", "dc"])
})

test("every turned level stays playable, and the turns lead back to the start", () => {
  exampleV2.levels.forEach((level, at) => {
    const turned = (board: string[]) =>
      ({ ...exampleV2, levels: exampleV2.levels.map((item, n) => n === at ? { ...item, board } : item) })
    let board: string[] = level.board
    for (let quarter = 0; quarter < 4; quarter++) {
      board = turnBoard(board, "rotate")
      assert.ok(parseAnyGame(JSON.stringify(turned(board))))
      assert.ok(parseAnyGame(JSON.stringify(turned(turnBoard(board, "flip")))))
    }
    assert.deepEqual(board, level.board)
    assert.deepEqual(turnBoard(turnBoard(board, "flip"), "flip"), level.board)
  })
})
