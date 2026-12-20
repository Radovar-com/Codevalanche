/**
 * HOW A CODE BLOCK IN AN ANSWER IS COLOURED (owner, 13 Oct 2026: "like Codex").
 *
 * sugar-high stays the tokenizer -- it is the only highlighter installed, and
 * the message body lazy-loads it so it never reaches the /studio first-load
 * chunk. What this module owns is everything after the tokens:
 *
 * - the LANGUAGE TABLE: the presets sugar-high ships (Python, Rust, Go, C,
 *   Java, CSS, JSON) plus keyword sets it does not have (SQL, shell,
 *   PowerShell, YAML), and the languages that are prose, not code;
 * - REFINED TOKEN KINDS: sugar-high calls numbers and type names both
 *   `class`, and a called function an identifier; the palette tells them
 *   apart (keywords pink, types and functions purple, properties yellow,
 *   strings green, numbers orange, comments muted);
 * - DIFF LINES: a `diff`/`patch` block colours whole lines, `+` green, `-`
 *   red, `@@` muted, context neutral, while it streams too;
 * - TERMINAL OUTPUT: SGR escapes (`ESC[32m`) become calm colour spans and every
 *   other escape is dropped, so a pasted test run never shows `[0m`.
 *
 * The markup is ours: escaped text in `<span class="sh__token--kind">`, one
 * `<span class="sh__line">` per source line joined by "\n", no inline styles
 * (colours live in `app/studio-presentation.css`). The text content of the
 * result is exactly the input (minus ANSI escapes), which is what copy, quote
 * selection and every line count read.
 */

type SugarHighToken = [number, string]

/** The subset of a sugar-high language config this module passes through. */
type CodevalancheSugarHighLanguage = {
  keywords?: Set<string>
  typeKeywords?: Set<string>
  onCommentStart?(curr: string, next: string): number | boolean
  onCommentEnd?(prev: string, curr: string): number | boolean
  onQuote?(curr: string, i: number, code: string): number | null | undefined
  quotedKeys?: boolean
}

export type CodevalancheSugarHighModule = {
  tokenize(code: string, options?: CodevalancheSugarHighLanguage): SugarHighToken[]
  SugarHigh: { TokenTypes: { [key: number]: string } }
}

export type CodevalancheSugarHighPresets = Partial<Record<"css" | "rust" | "python" | "c" | "go" | "java" | "json", CodevalancheSugarHighLanguage>>

/** `code` is LF-normalised; `language` is the fence's info word, as written. */
export type CodevalancheCodeHighlighter = (code: string, language: string | null) => string

type LanguageKind =
  | "script" | "python" | "rust" | "go" | "c" | "java" | "css" | "json"
  | "sql" | "shell" | "powershell" | "yaml" | "diff" | "plain"

const LANGUAGE_ALIASES: ReadonlyArray<[LanguageKind, readonly string[]]> = [
  ["python", ["py", "python", "python3", "py3", "pyi", "ipython"]],
  ["rust", ["rs", "rust"]],
  ["go", ["go", "golang"]],
  ["c", ["c", "h", "cpp", "c++", "cc", "cxx", "hpp", "hxx", "objc", "objective-c", "cuda"]],
  ["java", ["java", "kotlin", "kt", "kts", "scala", "swift", "dart", "cs", "csharp", "c#", "groovy", "gradle"]],
  ["css", ["css", "scss", "sass", "less", "pcss", "postcss"]],
  ["json", ["json", "jsonc", "json5", "jsonl", "ndjson", "geojson", "webmanifest"]],
  ["sql", ["sql", "postgres", "postgresql", "psql", "pgsql", "mysql", "mariadb", "sqlite", "plsql", "tsql", "mssql", "bigquery", "snowflake"]],
  ["shell", ["sh", "bash", "zsh", "fish", "ksh", "shell", "shellscript", "console", "terminal", "shell-session", "shellsession", "bat", "batch", "cmd", "dockerfile", "docker", "makefile", "make"]],
  ["powershell", ["powershell", "ps", "ps1", "psm1", "psd1", "pwsh", "posh"]],
  ["yaml", ["yaml", "yml", "toml", "ini", "cfg", "conf", "env", "dotenv", "properties", "editorconfig", "gitconfig"]],
  ["diff", ["diff", "patch", "udiff", "git-diff"]],
  ["plain", ["text", "txt", "plain", "plaintext", "log", "logs", "output", "out", "md", "markdown", "mdx", "csv", "tsv", "none", "nohighlight"]],
]

const LANGUAGE_KIND_BY_ALIAS = new Map<string, LanguageKind>(
  LANGUAGE_ALIASES.flatMap(([kind, aliases]) => aliases.map((alias) => [alias, kind] as [string, LanguageKind])),
)

export function resolveCodevalancheCodeLanguageKind(language: string | null | undefined): LanguageKind {
  if (!language) return "script"
  return LANGUAGE_KIND_BY_ALIAS.get(language.trim().toLowerCase()) ?? "script"
}

function caseInsensitive(words: readonly string[]): Set<string> {
  const set = new Set<string>()
  for (const word of words) {
    set.add(word)
    set.add(word.toLowerCase())
    set.add(word.toUpperCase())
    set.add(word[0]!.toUpperCase() + word.slice(1).toLowerCase())
  }
  return set
}

// Comment kinds follow sugar-high's contract: a start returns the kind (1 a
// line comment, 2 a block comment) and the comment ends where the end
// callback returns the same kind.
const SQL_LANGUAGE: CodevalancheSugarHighLanguage = {
  keywords: caseInsensitive([
    "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "cross", "on", "using", "group", "by", "order",
    "having", "limit", "offset", "fetch", "insert", "into", "values", "update", "set", "delete", "create", "table", "index", "view",
    "drop", "alter", "add", "column", "primary", "key", "foreign", "references", "not", "null", "default", "unique", "and", "or",
    "as", "distinct", "case", "when", "then", "else", "end", "in", "is", "like", "ilike", "between", "exists", "union", "all",
    "with", "returning", "if", "begin", "commit", "rollback", "transaction", "constraint", "check", "asc", "desc", "true", "false",
    "grant", "revoke", "trigger", "function", "procedure", "returns", "language", "declare", "cascade", "materialized", "over",
    "partition", "window", "conflict", "do", "nothing", "replace", "temporary", "temp", "schema", "database", "truncate", "explain",
  ]),
  typeKeywords: caseInsensitive([
    "int", "integer", "bigint", "smallint", "tinyint", "text", "varchar", "char", "boolean", "bool", "date", "time", "timestamp",
    "timestamptz", "interval", "numeric", "decimal", "real", "float", "double", "serial", "bigserial", "uuid", "json", "jsonb",
    "blob", "bytea", "money",
  ]),
  onCommentStart: (curr, next) => (curr === "-" && next === "-" ? 1 : curr === "/" && next === "*" ? 2 : 0),
  onCommentEnd: (prev, curr) => (curr === "\n" ? 1 : prev === "*" && curr === "/" ? 2 : 0),
}

const SHELL_LANGUAGE: CodevalancheSugarHighLanguage = {
  keywords: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function", "return",
    "local", "export", "readonly", "declare", "unset", "source", "alias", "select", "time", "break", "continue", "exit",
    "set", "shift", "trap", "eval", "exec",
  ]),
  onCommentStart: (curr) => (curr === "#" ? 1 : 0),
  onCommentEnd: (_prev, curr) => (curr === "\n" ? 1 : 0),
}

const POWERSHELL_LANGUAGE: CodevalancheSugarHighLanguage = {
  keywords: caseInsensitive([
    "function", "param", "if", "else", "elseif", "foreach", "for", "while", "do", "until", "switch", "try", "catch", "finally",
    "return", "throw", "break", "continue", "begin", "process", "end", "filter", "in", "trap", "exit", "class", "enum", "using",
    "data", "dynamicparam", "workflow",
  ]),
  onCommentStart: (curr, next) => (curr === "<" && next === "#" ? 2 : curr === "#" ? 1 : 0),
  onCommentEnd: (prev, curr) => (curr === "\n" ? 1 : prev === "#" && curr === ">" ? 2 : 0),
}

const YAML_LANGUAGE: CodevalancheSugarHighLanguage = {
  keywords: caseInsensitive(["true", "false", "null", "yes", "no", "on", "off"]),
  onCommentStart: (curr, next) => (curr === "#" || (curr === ";" && next === " ") ? 1 : 0),
  onCommentEnd: (_prev, curr) => (curr === "\n" ? 1 : 0),
}

/** Literal values read as values, not as control flow. */
const CONSTANT_WORDS = new Set([
  "true", "false", "null", "undefined", "NaN", "Infinity", "None", "True", "False", "nil", "TRUE", "FALSE", "NULL", "yes", "no",
])
/** TypeScript's built-in type names arrive as keywords from sugar-high. */
const SCRIPT_TYPE_WORDS = new Set(["number", "string", "boolean", "void", "any", "unknown", "never", "bigint", "symbol", "object"])

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/gu, (character) => (
    character === "&" ? "&amp;" : character === "<" ? "&lt;" : character === ">" ? "&gt;" : "&quot;"
  ))
}

/** Joins per-line inner HTML into the block's markup; text content is the source exactly. */
function joinLines(lines: string[], classOf?: (index: number) => string | null): string {
  return lines.map((inner, index) => {
    const extra = classOf?.(index)
    return `<span class="${extra ? `sh__line ${extra}` : "sh__line"}">${inner}</span>`
  }).join("\n")
}

function renderPlain(code: string): string {
  return joinLines(code.split("\n").map(escapeHtml))
}

/**
 * A unified diff, line by line. `---`/`+++` are file headers only before the
 * first hunk of a file (a removed line that itself starts with `--` is still
 * a removal), and a line that is still arriving is coloured by the same rule.
 */
function renderDiff(code: string): string {
  const lines = code.split("\n")
  const classes: (string | null)[] = []
  let inHeader = true
  for (const line of lines) {
    if (/^diff --git |^Index: |^={3,}$/u.test(line)) {
      inHeader = true
      classes.push("sh__line--diff-meta")
    } else if (line.startsWith("@@")) {
      inHeader = false
      classes.push("sh__line--diff-hunk")
    } else if (inHeader && /^(?:---|\+\+\+)(?:\s|$)|^(?:index |new file mode |deleted file mode |similarity index |rename (?:from|to) |old mode |new mode |Binary files )/u.test(line)) {
      classes.push("sh__line--diff-meta")
    } else if (line.startsWith("+")) {
      classes.push("sh__line--diff-add")
    } else if (line.startsWith("-")) {
      classes.push("sh__line--diff-remove")
    } else {
      classes.push(null)
    }
  }
  return joinLines(lines.map((line) => (line ? `<span class="sh__token--diff">${escapeHtml(line)}</span>` : "")), (index) => classes[index] ?? null)
}

// ── terminal output ───────────────────────────────────────────────────────

const ESCAPE = "\u001b"
/**
 * CSI (`ESC[...X`), OSC (`ESC]...BEL` / `ESC]...ESC\`) and two-byte escapes. A
 * sequence cut off mid-stream (`ESC[3`) is consumed too, never shown as `[3`.
 */
// eslint-disable-next-line no-control-regex -- terminal escape sequences are exactly what this reads
const ANSI_SEQUENCE = /\u001b(?:\[([0-9;:?]*)([@-~])?|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu
const ANSI_COLOURS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const

export function hasCodevalancheAnsiEscapes(code: string): boolean {
  return code.includes(ESCAPE)
}

/** The visible text of terminal output: every escape sequence removed. */
export function stripCodevalancheAnsiEscapes(code: string): string {
  return code.includes(ESCAPE) ? code.replace(ANSI_SEQUENCE, "").replaceAll(ESCAPE, "") : code
}

type AnsiState = { colour: string | null; bold: boolean; dim: boolean; italic: boolean; underline: boolean }

function applySgr(state: AnsiState, parameters: string): void {
  const codes = parameters === "" ? [0] : parameters.split(/[;:]/u).map((value) => (value === "" ? 0 : Number(value)))
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!
    if (code === 0) Object.assign(state, { colour: null, bold: false, dim: false, italic: false, underline: false })
    else if (code === 1) state.bold = true
    else if (code === 2) state.dim = true
    else if (code === 3) state.italic = true
    else if (code === 4) state.underline = true
    else if (code === 22) Object.assign(state, { bold: false, dim: false })
    else if (code === 23) state.italic = false
    else if (code === 24) state.underline = false
    else if (code >= 30 && code <= 37) state.colour = ANSI_COLOURS[code - 30]!
    else if (code >= 90 && code <= 97) state.colour = ANSI_COLOURS[code - 90]!
    else if (code === 39) state.colour = null
    // 256-colour and true-colour selections are consumed, not drawn: the
    // palette stays the app's own, calm in both themes.
    else if (code === 38 || code === 48 || code === 58) index += codes[index + 1] === 5 ? 2 : codes[index + 1] === 2 ? 4 : 1
  }
}

function ansiClass(state: AnsiState): string {
  return [
    state.colour ? `cv-ansi-${state.colour}` : "",
    state.bold ? "cv-ansi-bold" : "",
    state.dim ? "cv-ansi-dim" : "",
    state.italic ? "cv-ansi-italic" : "",
    state.underline ? "cv-ansi-underline" : "",
  ].filter(Boolean).join(" ")
}

function renderAnsi(code: string): string {
  const state: AnsiState = { colour: null, bold: false, dim: false, italic: false, underline: false }
  const lines: string[] = [""]
  const write = (text: string) => {
    if (!text) return
    const className = ansiClass(state)
    const parts = text.split("\n")
    parts.forEach((part, index) => {
      if (index > 0) lines.push("")
      if (!part) return
      const escaped = escapeHtml(part)
      lines[lines.length - 1] += className ? `<span class="${className}">${escaped}</span>` : escaped
    })
  }
  let cursor = 0
  for (const match of code.matchAll(ANSI_SEQUENCE)) {
    write(code.slice(cursor, match.index).replaceAll(ESCAPE, ""))
    if (match[2] === "m") applySgr(state, match[1] ?? "")
    cursor = match.index + match[0].length
  }
  write(code.slice(cursor).replaceAll(ESCAPE, ""))
  return joinLines(lines)
}

// ── tokens ────────────────────────────────────────────────────────────────

function languageConfig(kind: LanguageKind, presets: CodevalancheSugarHighPresets): CodevalancheSugarHighLanguage | undefined {
  switch (kind) {
    case "python": case "rust": case "go": case "c": case "java": case "css": case "json": return presets[kind]
    case "sql": return SQL_LANGUAGE
    case "shell": return SHELL_LANGUAGE
    case "powershell": return POWERSHELL_LANGUAGE
    case "yaml": return YAML_LANGUAGE
    default: return undefined
  }
}

function renderTokens(tokens: SugarHighToken[], typeNames: { [key: number]: string }, kind: LanguageKind): string {
  const names = tokens.map(([type]) => typeNames[type] ?? "identifier")
  const nextSignificant = (index: number): number => {
    let next = index + 1
    while (next < tokens.length && (names[next] === "space")) next += 1
    return next
  }
  const previousSignificant = (index: number): number => {
    let previous = index - 1
    while (previous >= 0 && names[previous] === "space") previous -= 1
    return previous
  }
  const lines: string[] = [""]
  tokens.forEach(([, value], index) => {
    let name = names[index]!
    const next = nextSignificant(index)
    const nextValue = next < tokens.length ? tokens[next]![1] : ""
    if (name === "class") {
      name = /^(?:\d|0[xob])/iu.test(value) ? "number" : "type"
    } else if (name === "keyword") {
      if (CONSTANT_WORDS.has(value)) name = "constant"
      else if (kind === "script" && SCRIPT_TYPE_WORDS.has(value)) name = "type"
    } else if (name === "identifier" || name === "property") {
      if ((kind === "shell" || kind === "powershell") && value.startsWith("$")) name = "variable"
      else if (nextValue.startsWith("(")) name = "function"
    }
    if (kind === "yaml" && name !== "comment" && name !== "string" && nextValue.startsWith(":")) {
      const previous = previousSignificant(index)
      if (previous < 0 || names[previous] === "break" || tokens[previous]![1] === "-") name = "property"
    }
    const pieces = value.split("\n")
    pieces.forEach((piece, pieceIndex) => {
      if (pieceIndex > 0) lines.push("")
      if (!piece) return
      lines[lines.length - 1] += name === "space" || name === "break"
        ? escapeHtml(piece)
        : `<span class="sh__token--${name}">${escapeHtml(piece)}</span>`
    })
  })
  return joinLines(lines)
}

/**
 * The highlighter the code block calls, built once sugar-high has loaded. A
 * block that cannot be tokenized (sugar-high throwing on some input) is drawn
 * plain rather than not at all.
 */
export function createCodevalancheCodeHighlighter(sugarHigh: CodevalancheSugarHighModule, presets: CodevalancheSugarHighPresets): CodevalancheCodeHighlighter {
  const typeNames = sugarHigh.SugarHigh.TokenTypes
  return (code, language) => {
    if (hasCodevalancheAnsiEscapes(code)) return renderAnsi(code)
    const kind = resolveCodevalancheCodeLanguageKind(language)
    if (kind === "diff") return renderDiff(code)
    if (kind === "plain") return renderPlain(code)
    try {
      return renderTokens(sugarHigh.tokenize(code, languageConfig(kind, presets)), typeNames, kind)
    } catch {
      return renderPlain(code)
    }
  }
}
