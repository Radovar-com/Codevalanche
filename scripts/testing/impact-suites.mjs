import path from 'node:path'

// Read command operands without executing npm or any recipe from a commit.
export function suiteCatalog(files, scripts) {
  const fileSet = new Set(files)
  const testFiles = files.filter(file => /\.test\.[cm]?[jt]sx?$/u.test(file))
  const globs = new Map()
  function expand(operand) {
    if (!/[?*[{]/u.test(operand)) return fileSet.has(operand) ? [operand] : []
    if (!globs.has(operand)) {
      const prefix = operand.split(/[?*[{]/u, 1)[0]
      globs.set(operand, testFiles.filter(file => file.startsWith(prefix) && path.posix.matchesGlob(file, operand)))
    }
    return globs.get(operand)
  }
  return function discoverLane(script) {
    const seen = new Set(), found = new Set(), missing = new Set()
    function discover(name) {
      if (seen.has(name)) return
      seen.add(name)
      if (!Object.hasOwn(scripts,name)) { missing.add(name); return }
      const command = [scripts['pre'+name], scripts[name], scripts['post'+name]].filter(Boolean).join(' && ')
      for (const token of command.matchAll(/"([^"]+)"|'([^']+)'|([^\s"';&|<>]+)/gu)) {
        const operand = path.posix.normalize((token[1] ?? token[2] ?? token[3]).replaceAll('\\','/'))
        if (!/\.test\.[cm]?[jt]sx?$/u.test(operand)) continue
        const hits = expand(operand)
        // An empty glob enumerates no current tests. A missing literal is a broken command.
        if (!hits.length && !/[?*[{]/u.test(operand)) missing.add(operand)
        for (const file of hits) found.add(file)
      }
      for (const match of command.matchAll(/(?:^|&&)\s*node scripts\/testing\/run-batches\.mjs ([^&|\n]+)/gu)) {
        for (const child of match[1].trim().split(/\s+/u)) discover(child)
      }
      for (const match of command.matchAll(/(?:^|\s)--suita\s+["']?([\w:.-]+)/gu)) discover(match[1])
      for (const match of command.matchAll(/npm (?:run(?:-script)? ([\w:.-]+)|(test)\b)/gu)) discover(match[1] ?? 'test')
    }
    discover(script)
    return { tests: [...found].sort(), missing: [...missing] }
  }
}
