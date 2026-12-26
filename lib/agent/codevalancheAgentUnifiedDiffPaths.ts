type CodevalancheAgentUnifiedDiffPathParseResult =
  | { ok: true; paths: string[] }
  | { ok: false; paths: string[]; error: "invalid_git_path_encoding" }

function parseCodevalancheAgentUnifiedDiffChangedPaths(
  diff: string,
): CodevalancheAgentUnifiedDiffPathParseResult {
  const paths = new Set<string>()
  let hunk: { oldRemaining: number; newRemaining: number } | null = null
  let provisionalPaths: Set<string> | null = null
  let sectionHasNamedPaths = false
  const flushProvisional = () => {
    if (!sectionHasNamedPaths) for (const candidate of provisionalPaths ?? []) paths.add(candidate)
    provisionalPaths = null
    sectionHasNamedPaths = false
  }

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushProvisional()
      hunk = null
      const tokens = splitGitHeaderPathTokens(line.slice("diff --git ".length))
      if (!tokens) return invalidResult(paths)
      // A rename/copy with spaces has an ambiguous header. Its extended
      // headers name both paths exactly; use those rather than word fragments.
      const destination = tokens.length > 2 ? (provisionalPaths = new Set<string>()) : paths
      for (const token of tokens) {
        if (!addUnifiedDiffPath(destination, token, "strip_prefix_component")) return invalidResult(paths)
      }
      continue
    }

    if (hunk) {
      if (consumeUnifiedDiffHunkBodyLine(hunk, line)) {
        if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) hunk = null
        continue
      }
      // Under git's own fragment grammar the hunk body ends at the first line
      // that carries none of the body prefixes, so the hunk ends here and this
      // line is re-read below as a header candidate. Ending it early can only
      // add paths, and over-reporting a path costs a refusal while
      // under-reporting one lets `git apply` write a file the gate never saw.
      hunk = null
    }

    const parsedHunk = parseUnifiedDiffHunkCounts(line)
    if (parsedHunk) {
      hunk = parsedHunk.oldRemaining <= 0 && parsedHunk.newRemaining <= 0
        ? null
        : parsedHunk
      continue
    }

    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      sectionHasNamedPaths = true
      if (!addUnifiedDiffPath(paths, line.slice(4), "strip_prefix_component")) {
        return invalidResult(paths)
      }
      continue
    }
    // git writes rename/copy paths without a patch prefix, so these are already
    // workspace-relative and must not lose a component.
    if (line.startsWith("rename to ") || line.startsWith("rename from ")) {
      sectionHasNamedPaths = true
      if (!addUnifiedDiffPath(paths, line.replace(/^rename (?:to|from)\s+/, ""), "keep_whole_path")) {
        return invalidResult(paths)
      }
      continue
    }
    if (line.startsWith("copy to ") || line.startsWith("copy from ")) {
      sectionHasNamedPaths = true
      if (!addUnifiedDiffPath(paths, line.replace(/^copy (?:to|from)\s+/, ""), "keep_whole_path")) {
        return invalidResult(paths)
      }
    }
  }

  flushProvisional()
  return { ok: true, paths: [...paths] }
}

export function extractCodevalancheAgentUnifiedDiffChangedPaths(diff: string): string[] {
  return parseCodevalancheAgentUnifiedDiffChangedPaths(diff).paths
}

function invalidResult(paths: Set<string>): CodevalancheAgentUnifiedDiffPathParseResult {
  return {
    ok: false,
    paths: [...paths],
    error: "invalid_git_path_encoding",
  }
}

function consumeUnifiedDiffHunkBodyLine(
  hunk: { oldRemaining: number; newRemaining: number },
  line: string,
): boolean {
  // "\ No newline at end of file" annotates the preceding line rather than
  // being a line of the body, so it spends no budget on either side.
  if (line.startsWith("\\")) return true
  // git apply reads a zero-length line as an empty context line, because patch
  // transports routinely strip the single leading space off one. Spending no
  // budget on it desynchronizes the hunk from the diff and swallows every file
  // header that follows.
  if (line === "" || line.startsWith(" ")) {
    hunk.oldRemaining -= 1
    hunk.newRemaining -= 1
    return true
  }
  if (line.startsWith("-")) {
    hunk.oldRemaining -= 1
    return true
  }
  if (line.startsWith("+")) {
    hunk.newRemaining -= 1
    return true
  }
  return false
}

function parseUnifiedDiffHunkCounts(
  line: string,
): { oldRemaining: number; newRemaining: number } | null {
  const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
  if (!match) return null
  return {
    oldRemaining: match[1] === undefined ? 1 : Number(match[1]),
    newRemaining: match[2] === undefined ? 1 : Number(match[2]),
  }
}

function splitGitHeaderPathTokens(header: string): string[] | null {
  // Git leaves spaces unquoted. For an unchanged path (including binary
  // patches with no ---/+++ lines), the header is exactly a/X b/X.
  if (header.startsWith("a/")) {
    for (let boundary = header.indexOf(" b/"); boundary >= 0; boundary = header.indexOf(" b/", boundary + 1)) {
      if (header.slice(2, boundary) === header.slice(boundary + 3)) {
        return [header.slice(0, boundary), header.slice(boundary + 1)]
      }
    }
  }
  const tokens: string[] = []
  let index = 0
  while (index < header.length) {
    while (index < header.length && /\s/.test(header[index] || "")) index += 1
    if (index >= header.length) break
    const start = index
    if (header[index] !== '"') {
      while (index < header.length && !/\s/.test(header[index] || "")) index += 1
      tokens.push(header.slice(start, index))
      continue
    }

    index += 1
    let closed = false
    while (index < header.length) {
      const character = header[index]
      if (character === "\\") {
        index += 2
        continue
      }
      index += 1
      if (character === '"') {
        closed = true
        break
      }
    }
    if (!closed || (index < header.length && !/\s/.test(header[index] || ""))) return null
    tokens.push(header.slice(start, index))
  }
  return tokens
}

type UnifiedDiffPathPrefixMode = "strip_prefix_component" | "keep_whole_path"

function addUnifiedDiffPath(
  paths: Set<string>,
  rawPath: string,
  prefixMode: UnifiedDiffPathPrefixMode,
): boolean {
  const normalized = normalizeUnifiedDiffPath(rawPath, prefixMode)
  if (!normalized.ok) return false
  if (normalized.path) paths.add(normalized.path)
  return true
}

function normalizeUnifiedDiffPath(
  rawPath: string,
  prefixMode: UnifiedDiffPathPrefixMode,
): { ok: true; path: string | null } | { ok: false } {
  const pathToken = extractUnifiedDiffPathToken(rawPath)
  if (!pathToken.ok) return { ok: false }
  if (!pathToken.value || pathToken.value === "/dev/null") return { ok: true, path: null }
  const decoded = decodeGitCQuotedPath(pathToken.value)
  if (decoded === null) return { ok: false }
  if (decoded === "/dev/null") return { ok: true, path: null }

  const normalized = decoded.replace(/\\/g, "/").replace(/^\.\/+/, "")
  const stripped = prefixMode === "strip_prefix_component"
    ? stripUnifiedDiffPathPrefixComponent(normalized)
    : normalized
  return { ok: true, path: stripped.trim() || null }
}

// `git apply` runs at -p1 and drops one leading component whatever it is
// called, so "a/" and "b/" are a convention rather than the rule. Stripping
// only those two leaves the gate validating "x/docs/specs/f.md" while git
// writes "docs/specs/f.md", and a protected root anchored at the start of the
// path then matches neither. A path with nothing left to strip keeps its only
// component, which is what git does with it too.
function stripUnifiedDiffPathPrefixComponent(value: string): string {
  const separator = value.indexOf("/")
  if (separator < 0) return value
  return value.slice(separator + 1) || value
}

function extractUnifiedDiffPathToken(
  rawPath: string,
): { ok: true; value: string } | { ok: false } {
  const trimmed = rawPath.trim()
  if (!trimmed.startsWith('"')) {
    return { ok: true, value: (rawPath.split("\t", 1)[0] || "").trim() }
  }

  let index = 1
  while (index < trimmed.length) {
    const character = trimmed[index]
    if (character === "\\") {
      index += 2
      continue
    }
    if (character === '"') {
      const suffix = trimmed.slice(index + 1)
      if (suffix && !suffix.startsWith("\t")) return { ok: false }
      return { ok: true, value: trimmed.slice(0, index + 1) }
    }
    index += 1
  }
  return { ok: false }
}

/** Git's C-style quoted path (octal bytes included) as its real name; null when it is malformed. */
export function decodeGitCQuotedPath(value: string): string | null {
  if (!value.startsWith('"')) return value.endsWith('"') ? null : value
  if (!value.endsWith('"') || value.length < 2) return null

  const bytes: number[] = []
  const encoder = new TextEncoder()
  const escapes: Record<string, number> = {
    a: 0x07,
    b: 0x08,
    t: 0x09,
    n: 0x0a,
    v: 0x0b,
    f: 0x0c,
    r: 0x0d,
    '"': 0x22,
    "\\": 0x5c,
  }
  const body = value.slice(1, -1)
  for (let index = 0; index < body.length;) {
    const character = body[index] || ""
    if (character !== "\\") {
      const codePoint = body.codePointAt(index)
      if (codePoint === undefined) return null
      bytes.push(...encoder.encode(String.fromCodePoint(codePoint)))
      index += codePoint > 0xffff ? 2 : 1
      continue
    }

    const escaped = body[index + 1]
    if (escaped === undefined) return null
    if (Object.hasOwn(escapes, escaped)) {
      bytes.push(escapes[escaped] as number)
      index += 2
      continue
    }
    if (!/[0-7]/.test(escaped)) return null
    const octal = /^([0-7]{1,3})/.exec(body.slice(index + 1))?.[1]
    if (!octal) return null
    const byte = Number.parseInt(octal, 8)
    if (byte > 0xff) return null
    bytes.push(byte)
    index += 1 + octal.length
  }

  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes))
    return decoded.includes("\0") ? null : decoded
  } catch {
    return null
  }
}
