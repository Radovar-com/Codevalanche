export type BoardTurn = "flip" | "rotate"

/** A mirrored board, or the board after a quarter turn to the right. */
export function turnBoard(rows: readonly string[], how: BoardTurn) {
  return rows.map((row, y) => Array.from(row, (_, x) =>
    how === "flip" ? row[row.length - 1 - x] : rows[rows.length - 1 - x][y]).join(""))
}
