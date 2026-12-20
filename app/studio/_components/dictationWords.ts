import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"

type Options = { protect?: boolean; ignored?: boolean }
export type Correction = readonly [heard: string, written: string, options?: Options]
export type DictionaryScope = { all: string; project?: string }
export function dictionaryScope(subject?: StudioComposerDraftStorageSubject | null, project?: string) {
  if (!subject?.userId || !subject.tenantId) return
  const key = (id: string | null) => "codevalanche.dictation.v1." + JSON.stringify([subject.tenantId, subject.userId, id])
  return { all: key(null), project: project ? key(project) : undefined }
}

const normalize = (text: string) => text.normalize("NFC").replaceAll("’", "'").trim().replace(/\s+/gu, " ").toLowerCase()
function valid(pair: unknown): pair is Correction {
  if (!Array.isArray(pair) || (pair.length !== 2 && pair.length !== 3)) return false
  const options = pair[2]
  if (pair.length === 3 && (!options || typeof options !== "object" || Array.isArray(options) ||
    !Object.entries(options).every(([key, value]) => (key === "protect" || key === "ignored") && typeof value === "boolean"))) return false
  return pair.slice(0, 2).every(s => typeof s === "string" &&
    s.trim() === s && s.length > 0 && s.length <= 64 && /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} ._+#’'-]*$/u.test(s) &&
    !/(?<![\p{L}\p{M}])'|'(?!\p{L})/u.test(s))
}

export function dictionary(key: string): Correction[] | null {
  try {
    const raw = globalThis.localStorage.getItem(key)
    if (raw === null) return []
    if (raw.length > 24000) return null
    const entries: unknown = JSON.parse(raw)
    return Array.isArray(entries) && entries.length <= 100 && entries.every(valid) ? entries : null
  } catch { return null }
}

export function updateWord(key: string, heard: string, written: string | null, options: Options = {}, previous: string | null = heard) {
  const prior = dictionary(key)
  if (!prior) return null
  const next = prior.filter(([term]) => previous === null || normalize(term) !== normalize(previous))
  if (written !== null) {
    if (next.some(([term]) => normalize(term) === normalize(heard))) return null
    const pair: Correction = options.protect || options.ignored ? [heard, written, options] : [heard, written]
    if (!valid(pair)) return null
    next.unshift(pair)
  }
  if (next.length > 100) return null
  try { globalThis.localStorage.setItem(key, JSON.stringify(next)); return next } catch { return null }
}

type Rewrite = (text: string) => string

function rewriteOutside(text: string, spans: Iterable<RegExpExecArray>, rewrite: Rewrite) {
  let result = "", start = 0
  for (const match of spans) {
    if (match.index > start) result += rewrite(text.slice(start, match.index))
    const end = match.index + match[0].length
    if (end > start) result += text.slice(Math.max(start, match.index), end)
    start = Math.max(start, end)
  }
  return result + rewrite(text.slice(start))
}

// Keep code fences (even unfinished ones) across lines. Inspect a whole line
// for code before splitting it into prose, function calls and path/URL tokens.
const markdown = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`]*(?:`|$)/gu
const codeLine = /[{}<>]|::|&&|\|\||^\s*(?:(?:const|let|var|return|import|def|class|function)\s|[\p{L}\p{N}_$.]+\s*=)/u
// Only command-shaped prefixes, so a mention of Git in prose remains editable.
const commandPrefixes = [
  /^[ \t]*(?:\$|\/[\w-]+)/,
  /(?<!\S)(?:get|set|add|remove|copy|move|new|test|invoke)-(?:content|item|childitem|path|command|expression|location)/,
  /(?<!\S)git[ \t]+(?:add|commit|checkout|switch|branch|restore|merge|rebase|push|pull|clone|diff|log|show|status|reset|rm|mv|tag|fetch|stash)/,
  /(?<!\S)(?:npm|pnpm|yarn)[ \t]+(?:run|exec|add|install|test|start|build)/,
]
const command = new RegExp("(?:" + commandPrefixes.map(prefix => prefix.source).join("|") + ")(?=[ \\t]|$)[^\\r\\n]*", "gimu")
const literal = new RegExp([
  /(?<!\S)--?[\w.-]+=(?:"[^"\r\n]*"|'[^'\r\n]*'|[„“«][^”»\r\n]*[”»])/,
  /[„“«][^„“«”»\\/\r\n]*[\\/][^„“«”»\r\n]*[”»]/,
  /"[^"\\/\r\n]*[\\/][^"\r\n]*"|'[^'\\/\r\n]*[\\/][^'\r\n]*'/,
  /(?<![\p{L}\p{N}_$.])[\p{L}\p{N}_$.]+\([^\r\n]*\)/u,
  /(?<!\S)(?:\S*[\\/@=]\S+|www\.\S+|--\S+)/,
].map(pattern => pattern.source).join("|"), "gu")
function rewriteProse(text: string, rewrite: Rewrite) {
  // A command may contain inline Markdown or overlap a fence spanning multiple lines.
  const spans = [...text.matchAll(markdown), ...text.matchAll(command)].sort((a, b) => a.index - b.index)
  return rewriteOutside(text, spans, part => part.replace(/[^\r\n]+/gu, line =>
    codeLine.test(line) ? line : rewriteOutside(line, line.matchAll(literal), rewrite)))
}

// Match the longest whole phrase. Only the untouched gaps reach the next pass.
function replaceTerms(text: string, rules: Map<string, string>, fallback: Rewrite, protect = false) {
  if (!text || !rules.size) return fallback(text)
  const tokens = [...text.matchAll(/[\p{L}\p{N}\p{M}_+#-]+(?:[.'’][\p{L}\p{N}\p{M}_+#-]+)*/gu)]
  let result = "", start = 0
  for (let i = 0; i < tokens.length; i++) {
    const from = tokens[i]!.index
    if (from && !/[\s(„“«"‘',;]/u.test(text[from - 1]!)) continue
    let best: { end: number; index: number; replacement: string } | undefined
    for (let j = i; j < tokens.length; j++) {
      const part = tokens[j]!
      const end = part.index + part[0].length
      if (end - from > 128) break
      const next = text[end]
      if (next && !/[\s.,!?;:)"”»’']/u.test(next)) continue
      const replacement = rules.get(normalize(text.slice(from, end)))
      if (replacement !== undefined) best = { end, index: j, replacement }
      if (!next || !/[\p{Zs}\t]/u.test(next)) break
      const following = tokens[j + 1]
      if (!following || !/^[\p{Zs}\t]+$/u.test(text.slice(end, following.index))) break
    }
    if (best) {
      if (from > start) result += fallback(text.slice(start, from))
      if (!protect) {
        result += best.replacement || text.slice(from, best.end)
        i = best.index
      } else {
        // Another protection may start inside this one and extend past it.
        result += text.slice(Math.max(start, from), best.end)
      }
      start = Math.max(start, best.end)
    }
  }
  return result + fallback(text.slice(start))
}

// Only settled speech. Project rules override the same global phrase. Protected
// spans keep their exact bytes even inside longer names. Never reprocess output.
export function correctDictation(text: string, scope?: DictionaryScope, format: Rewrite = value => value) {
  if (!text) return text
  const rules = new Map<string, string>()
  const protectedTerms = new Map<string, string>()
  for (const key of [scope?.all, scope?.project]) {
    if (!key) continue
    for (const [source, target, options] of dictionary(key) ?? []) {
      if (options?.ignored) continue
      const term = normalize(source)
      if (options?.protect) {
        rules.delete(term)
        protectedTerms.set(term, "")
      } else {
        protectedTerms.delete(term)
        rules.set(term, target)
      }
    }
  }
  // Match a complete expansion before its own shorter source (Ana → Ana Pop).
  // An explicit rule for the full name still takes priority.
  const expansions: string[] = []
  for (const [source, target] of rules) {
    const name = normalize(target)
    if (!rules.has(name) && (" " + name + " ").includes(" " + source + " ")) expansions.push(name)
  }
  for (const name of expansions) rules.set(name, "")
  return rewriteProse(text, prose => replaceTerms(prose, protectedTerms, part => replaceTerms(part, rules, format), true))
}
