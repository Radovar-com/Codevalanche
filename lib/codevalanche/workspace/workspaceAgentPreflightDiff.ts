export function countWorkspacePreflightLines(content: string) {
  if (!content) return 0
  return content.split(/\r?\n/).filter((line, index, lines) =>
    !(index === lines.length - 1 && line === ""),
  ).length
}

export function countWorkspacePreflightChangedLines(before: string, after: string) {
  if (before === after) return 0
  const beforeLines = splitLinesForDiff(before)
  const afterLines = splitLinesForDiff(after)
  const lcs = longestCommonSubsequenceLength(beforeLines, afterLines)
  return beforeLines.length + afterLines.length - (2 * lcs)
}

function splitLinesForDiff(content: string) {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (normalized.length === 0) return []
  const lines = normalized.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

// Exact LCS length. The common prefix and suffix are equal lines that any LCS
// keeps, so only the changed middle is compared, and that comparison runs the
// bit-parallel row recurrence (Allison-Dix, Hyyro 2004) 32 columns per step
// instead of filling the O(n*m) table one cell at a time. Same length, so the
// same changed-line count, as the cell-by-cell table.
function longestCommonSubsequenceLength(left: string[], right: string[]) {
  let start = 0
  let leftEnd = left.length
  let rightEnd = right.length
  while (start < leftEnd && start < rightEnd && left[start] === right[start]) start += 1
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1
    rightEnd -= 1
  }
  const kept = start + (left.length - leftEnd)
  if (start === leftEnd || start === rightEnd) return kept
  return kept + bitParallelLcsLength(left, start, leftEnd, right, start, rightEnd)
}

function bitParallelLcsLength(
  left: readonly string[], leftStart: number, leftEnd: number,
  right: readonly string[], rightStart: number, rightEnd: number,
) {
  const width = rightEnd - rightStart
  const words = Math.ceil(width / 32)
  // Where each distinct line occurs in the right-hand window.
  const positions = new Map<string, number[]>()
  for (let index = rightStart; index < rightEnd; index += 1) {
    const line = right[index]!
    const list = positions.get(line)
    if (list) list.push(index - rightStart)
    else positions.set(line, [index - rightStart])
  }
  // V starts all ones; each zero bit left at the end is one LCS column.
  const row = new Uint32Array(words).fill(0xffffffff)
  const match = new Uint32Array(words)
  for (let index = leftStart; index < leftEnd; index += 1) {
    const occurrences = positions.get(left[index]!)
    if (!occurrences) continue
    for (const column of occurrences) match[column >>> 5] = match[column >>> 5]! | (1 << (column & 31))
    // V = (V + (V & M)) | (V & ~M), with the addition carried across words.
    let carry = 0
    for (let word = 0; word < words; word += 1) {
      const value = row[word]!
      const masked = (value & match[word]!) >>> 0
      const sum = value + masked + carry
      carry = sum > 0xffffffff ? 1 : 0
      row[word] = (sum >>> 0) | (value & ~match[word]!)
    }
    for (const column of occurrences) match[column >>> 5] = 0
  }
  let ones = 0
  for (let word = 0; word < words; word += 1) {
    let value = row[word]!
    // Bits past the window's last column are padding, not columns.
    if (word === words - 1 && width % 32 !== 0) value &= (1 << (width % 32)) - 1
    value -= (value >>> 1) & 0x55555555
    value = (value & 0x33333333) + ((value >>> 2) & 0x33333333)
    ones += Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
  }
  return width - ones
}
