/** Separates a pattern list without treating glob-internal commas as separators. */
class WorkspaceSearchPatternListError extends Error {
  constructor() {
    super("Invalid glob pattern list: unbalanced braces or character class.")
    this.name = "WorkspaceSearchPatternListError"
  }
}

export function parseWorkspaceSearchPatternList(value: string): string[] {
  const result: string[] = []
  let start = 0
  let braces = 0
  let inClass = false
  // Backslashes are workspace path separators; canonical path normalization
  // converts them to slashes, so they must not escape brace groups here.
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]
    if (char === "[" && !inClass) { inClass = true; continue }
    if (char === "]" && inClass) { inClass = false; continue }
    if (inClass) continue
    if (char === "{") braces += 1
    else if (char === "}") {
      braces -= 1
      if (braces < 0) throw new WorkspaceSearchPatternListError()
    } else if (char === "," && braces === 0) {
      const entry = value.slice(start, i).trim()
      if (entry) result.push(entry)
      start = i + 1
    }
  }
  if (braces !== 0 || inClass) throw new WorkspaceSearchPatternListError()
  const tail = value.slice(start).trim()
  if (tail) result.push(tail)
  return result
}
