/**
 * Projects can disambiguate a dictated name by its spelling. Match complete
 * names from the active workspace and preserve everything outside the span.
 */
import type { CodevalancheWorkspaceTreeEntry } from "../workspace/schemas/manifest.ts"

const SEPARATOR = Symbol("separator")
const MAX_SPOKEN_WORDS = 14
const WORD = /^[\p{L}\p{M}\p{N}]+$/u

type Part = string | typeof SEPARATOR
type Form = { name: string; parts: readonly Part[] }
type Token = { value: string; start: number; end: number }

export type CodevalancheVoiceCodeNameIndex = ReadonlyMap<string, readonly Form[]>

function tokenize(text: string): Token[] {
  const result: Token[] = []
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}]+|[^\s]/gu)) {
    const pieces = match[0].replace(/([\p{Ll}\p{N}])(?=\p{Lu})/gu, "$1 ")
      .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ").split(" ")
    let offset = match.index
    for (const piece of pieces) {
      result.push({ value: piece.normalize("NFC").toLowerCase(), start: offset, end: offset + piece.length })
      offset += piece.length
    }
  }
  return result
}

function spokenForms(name: string): readonly Part[][] {
  const parts = tokenize(name).map(token => token.value)
  if (parts.filter(part => WORD.test(part)).length < 2 || parts.length > MAX_SPOKEN_WORDS) return []
  const forms: Part[][] = [parts]
  // A decoder may join a camel-case basename and drop the internal capitals.
  // Keep the literal dot and extension as anchors for this spelling.
  const stem = parts.slice(0, -2)
  if (parts.at(-2) === "." && stem.length > 1 && stem.every(part => WORD.test(part))) {
    forms.push([stem.join(""), ".", parts.at(-1)!])
  }
  // A separator Whisper wrote as a word is only identified by the anchors
  // on both sides. No list of how punctuation is pronounced is needed.
  forms.push(parts.map((part, i) =>
    i > 0 && i < parts.length - 1 && [".", "/", "\\", "-", "_"].includes(part) ? SEPARATOR : part))
  const bare = parts.filter(part => part !== "-" && part !== "_" && !(name.startsWith("origin/") && part === "/"))
  if (bare.length !== parts.length && bare.length >= 2) forms.push(bare)
  const extension = parts.at(-1)!
  if (parts.at(-2) === "." && /^[a-z]{2,4}$/.test(extension)) {
    forms.push(...forms.map(form => [...form.slice(0, -1), ...extension]))
  }
  return forms
}

export function indexCodevalancheVoiceCodeNames(names: Iterable<string>): CodevalancheVoiceCodeNameIndex {
  const index = new Map<string, Form[]>()
  for (const name of new Set(names)) {
    if (!name || /[\r\n]/u.test(name)) continue
    for (const parts of spokenForms(name)) {
      const first = parts[0]
      if (typeof first !== "string") continue
      const group = index.get(first)
      const entry = { name, parts }
      if (group) group.push(entry)
      else index.set(first, [entry])
    }
  }
  return index
}

/** Whisper treats the prompt as preceding speech. Never displace actual
 * dictated words or include workspace names on a route that can go online. */
export function codevalancheVoiceDictationContext(
  tree: readonly CodevalancheWorkspaceTreeEntry[],
  localOnly: boolean,
  previous: string | null,
): string | null {
  if (!localOnly || previous) return previous
  const files = new Set<string>()
  let length = 0
  function visit(entries: readonly CodevalancheWorkspaceTreeEntry[]): boolean {
    for (const entry of entries) {
      if (entry.ignored || entry.name.startsWith(".")) continue
      if (entry.kind === "directory") {
        if (entry.children && !visit(entry.children)) return false
        continue
      }
      if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,62}\.[a-z0-9]{1,6}$/u.test(entry.name) || files.has(entry.name)) continue
      length += entry.name.length + (files.size ? 2 : 1)
      if (length > 320) return false
      files.add(entry.name)
    }
    return true
  }
  visit(tree)
  return files.size ? Array.from(files).join(", ") + "." : null
}

export function indexCodevalancheVoiceProjectTree(
  projectName: string | null | undefined,
  tree: readonly CodevalancheWorkspaceTreeEntry[],
): CodevalancheVoiceCodeNameIndex {
  const names = new Set(projectName ? [projectName] : [])
  const pathsByBasename = new Map<string, string | null>()
  const pending = [...tree]
  while (pending.length) {
    const entry = pending.pop()!
    if (entry.ignored) continue
    names.add(entry.path)
    if (pathsByBasename.has(entry.name) && pathsByBasename.get(entry.name) !== entry.path) {
      pathsByBasename.set(entry.name, null)
    } else pathsByBasename.set(entry.name, entry.path)
    if (entry.children) pending.push(...entry.children)
  }
  for (const [basename, path] of pathsByBasename) {
    if (path === null) continue
    names.add(basename)
    // A symbol often shares its source module's name. Only infer identifiers
    // with an explicit case boundary. Competing spellings still tie below.
    const stem = /^([\p{L}\p{N}]+)\.[a-z0-9]{1,6}$/u.exec(basename)?.[1]
    if (stem && /\p{Ll}\p{Lu}/u.test(stem)) names.add(stem)
  }
  return indexCodevalancheVoiceCodeNames(names)
}

function sameWord(previous: Token | undefined, next: Token | undefined) {
  return previous && next && previous.end === next.start && WORD.test(previous.value) && WORD.test(next.value)
}

function matchesSeparator(value: string) {
  return [".", "/", "\\", "-", "_"].includes(value) || /^\p{L}{1,10}$/u.test(value)
}

/** Join separators that the decoder already supplied in an unambiguous code format. */
function writeExplicitCodeFormats(text: string) {
  return text
    .replace(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\s*[\w.-]+(?:\s*\/\s*[\w.-]+)*)/gu,
      (_all, method: string, path: string) => `${method} ${path.replace(/\s+/gu, "")}`)
    .replace(/\b([A-Z])\s*:\s*\\\s*[\w.-]+(?:\s*\\\s*[\w.-]+)*/gu, path => path.replace(/\s+/gu, ""))
    .replace(/(^|\s)(--[\w]+(?:\s*-\s*[\w]+)+)/gu, (_all, before: string, flag: string) =>
      before + flag.replace(/\s+/gu, ""))
    .replace(/\b(\p{Lu}{2,10})\s+-\s+(\d+)\b/gu, "$1-$2")
    .replace(/(\d) +([,.]) +(\d)/gu, "$1$2$3")
}

export function writeCodevalancheVoiceCodeNames(text: string, index: CodevalancheVoiceCodeNameIndex): string {
  const tokens = tokenize(text)
  let result = "", copied = 0
  for (let at = 0; at < tokens.length;) {
    const first = tokens[at]!
    let chosen: string | null = null, length = 0, tied = false
    if (!sameWord(tokens[at - 1], first)) {
      for (const { name, parts } of index.get(first.value) ?? []) {
        const end = at + parts.length
        if (parts.length < length || end > tokens.length || sameWord(tokens[end - 1], tokens[end])) continue
        if (!parts.every((part, i) => {
          const actual = tokens[at + i]!.value
          return part === SEPARATOR ? matchesSeparator(actual) : actual === part
        })) continue
        if (parts.length > length) {
          chosen = name
          length = parts.length
          tied = false
        } else if (chosen !== name) tied = true
      }
    }
    if (chosen === null || tied) {
      at++
      continue
    }
    result += text.slice(copied, first.start) + chosen
    at += length
    copied = tokens[at - 1]!.end
  }
  return writeExplicitCodeFormats(result + text.slice(copied))
}
