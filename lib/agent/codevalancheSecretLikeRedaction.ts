import { findNativeSecretShapes, maskNativeSecretShapes, maskProviderTokenShapes, NATIVE_SECRET_TRIGGER_SOURCE, providerTokenPattern, providerTokenPatterns, PROVIDER_TEXT_TRIGGER_SOURCE } from "../codevalanche/redaction/secretShapes.ts"

/** Shared decoded-text rules; protocol keys and JSON syntax are never redacted. */
export type CodevalancheSecretRedactionOptions = {
  policy?: "owner" | "provider" | "api" | "diagnostic"
  keyRule?: boolean
  knownSecrets?: readonly string[]
}

const TRIGGER = new RegExp(
  `api[_-]?key|apikey|token|secret|password|credential|1//|authorization|${PROVIDER_TEXT_TRIGGER_SOURCE}|${NATIVE_SECRET_TRIGGER_SOURCE}`,
  "i",
)
const SECRET_JSON_KEY = /^[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|credential)$/i
const OWNER_BARE_SK = providerTokenPattern("openai-legacy-key", "stream")
const OWNER_BARE_GHP = providerTokenPattern("github-classic-pat", "stream")
const OWNER_PROVIDER_TOKENS = providerTokenPatterns("owner")
const GOOGLE_PROVIDER_TOKENS = providerTokenPatterns("agentProvider")
const GOOGLE_DIAGNOSTIC_TOKENS = providerTokenPatterns("agentDiagnostic")
const GOOGLE_API_TOKENS = providerTokenPatterns("agentApi")
// An unmatched quote needs a nonempty value before whitespace; a shell's
// closing quote in `grep "API_KEY=" file` is not an assignment value.
const ASSIGNMENT = /\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=(?![=>~])\s*)(\\"(?:[^\\\r\n]|\\(?!")[^\r\n])*\\"|\\'(?:[^\\\r\n]|\\(?!')[^\r\n])*\\'|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\\"(?:[^"\s\\]|\\(?!")[^\s])+|\\'(?:[^'\s\\]|\\(?!')[^\s])+|"(?:[^"\s\\]|\\[^\s])+|'(?:[^'\s\\]|\\[^\s])+|[^\s;'"`]+?)(?=\s|;|['"`]|$)/gi
const API_ASSIGNMENT = /\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=(?![=>~])\s*)(\\"(?:[^\\\r\n]|\\(?!")[^\r\n])*\\"|\\'(?:[^\\\r\n]|\\(?!')[^\r\n])*\\'|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\\"(?:[^"\s\\]|\\(?!")[^\s])+|\\'(?:[^'\s\\]|\\(?!')[^\s])+|"(?:[^"\s\\]|\\[^\s])+|'(?:[^'\s\\]|\\[^\s])+|[^\s;'"`,]+?)(?=\s|;|['"`,]|$)/gi
// Diagnostics do not exempt a value merely because it begins with a code operator.
const DIAGNOSTIC_ASSIGNMENT = new RegExp(ASSIGNMENT.source.replace("(?![=>~])", "").replaceAll("`", "").replaceAll("\\s*", "[ \\t]*"), ASSIGNMENT.flags)
const DIAGNOSTIC_ASSIGNMENT_PREFIX_SOURCE = DIAGNOSTIC_ASSIGNMENT.source.slice(0, DIAGNOSTIC_ASSIGNMENT.source.indexOf(")(") + 1)
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)/gi
const ANSI_CSI = new RegExp(String.raw`^\x1b\[[0-?]*[ -/]*[@-~]`, "u")
const ANSI_SGR_SOURCE = String.raw`\x1b\[[0-9]{1,3}(?:;[0-9]{1,3})*m`
const ANSI_SGR = new RegExp("^" + ANSI_SGR_SOURCE, "u")
const ANSI_SGR_ANYWHERE = new RegExp(ANSI_SGR_SOURCE, "gu")
// Sticky twins read a sequence AT an index without copying the rest of the
// text; slicing per escape made long, colour-heavy diagnostics quadratic.
const ANSI_CSI_AT = new RegExp(ANSI_CSI.source.slice(1), "uy")
const ANSI_SGR_AT = new RegExp(ANSI_SGR_SOURCE, "uy")
function readAnsiAt(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0] ?? null
}
const STYLED_MARKER_SOURCE = `(?:${ANSI_SGR_SOURCE})*\\[REDACTED\\](?:${ANSI_SGR_SOURCE})*`
// Only this complete public value may contain parameter semicolons; ordinary values keep their policy.
const ASSIGNMENT_WITH_STYLED_MARKER = new RegExp(ASSIGNMENT.source.replace(")(", ")(" + STYLED_MARKER_SOURCE + "|"), ASSIGNMENT.flags)
const API_ASSIGNMENT_WITH_STYLED_MARKER = new RegExp(API_ASSIGNMENT.source.replace(")(", ")(" + STYLED_MARKER_SOURCE + "|"), API_ASSIGNMENT.flags)

const CODE_WORDS = new Set([
  "await", "new", "null", "nil", "none", "true", "false", "undefined", "this", "self", "os", "process", "env",
  "getenv", "function", "lambda", "async", "yield", "typeof", "not", "input", "require", "import",
])
// Receivers whose attribute chains are lookups in code (`self.api_key`,
// `process.env.TOKEN`, `settings.SECRET`), never a secret's own spelling: a
// dotted literal such as `john.doe1985` or `whsec.live.abc` stays hidden.
const CODE_RECEIVERS = new Set([
  "self", "this", "cls", "os", "process", "env", "environ", "config", "conf", "cfg", "settings", "options", "opts",
  "args", "argv", "params", "props", "ctx", "context", "request", "req", "res", "response", "app", "state", "store",
  "secrets", "credentials", "creds", "auth", "session", "vars", "inputs", "input", "window", "global", "globalthis",
  "data", "payload", "body", "result", "user", "account", "client", "import",
])
// A JWT's base64url segments are far longer than an identifier, so they never form a chain.
const ATTRIBUTE_CHAIN = /^&?([A-Za-z_$][\w$]{0,23})(?:\.[A-Za-z_$][\w$]{0,23})+$/
// A whole variable reference: `$NAME`, `${NAME}`, `%NAME%`.
const REFERENCE = /^(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\}|%[A-Za-z_]\w*%)$/
// A call or an index on a name or chain: `getToken()`, `os.environ[`, `env(`.
const CALL_OR_INDEX = /^&?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[([]/
/**
 * Owner decision (4 Oct 2026): hide only the LITERAL value of a real
 * assignment. A right-hand side that is code is not a secret value, and
 * altering it would corrupt ordinary code the user reads. Code is recognised by
 * its SHAPE: a collection or expression opener, a substitution, a whole
 * variable reference, a call or index, a language keyword, or an attribute
 * chain on a code receiver. Anything else, brackets or symbols inside
 * included (`Xy7{kq]9Lm`, `p@ss(w0rd)`, `$3cr3t`, `!ChangeMe`), is a literal.
 */
export function isSecretAssignmentLiteral(value: string): boolean {
  if (value[0] === '"' || value[0] === "'" || value.startsWith('\\"') || value.startsWith("\\'")) return true
  if (/^[({[<]/.test(value) || value.startsWith("$(") || value.startsWith("${")) return false
  if (REFERENCE.test(value) || CALL_OR_INDEX.test(value)) return false
  if (CODE_WORDS.has(value.toLowerCase())) return false
  const chain = ATTRIBUTE_CHAIN.exec(value)
  return !(chain && CODE_RECEIVERS.has(chain[1]!.toLowerCase()))
}

export const BARE_REFERENCE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/
// An operator after the value on its line: an expression goes on (`cond ? a : b`, `a + b`, `a == b`).
const EXPRESSION_CONTINUES = /^[ \t]*[?+\-*/%|&^<>=!.([]/
const foldName = (name: string) => name.toLowerCase().replace(/[_$]/g, "")

/**
 * Code by context, for a bare name or chain on the right: the variable passed
 * through under its own name (`self.password = password`, `api_key = apiKey`),
 * or an expression that goes on after it. A literal never looks like either.
 */
export function isSecretAssignmentCodeInContext(input: { name: string; value: string; following: string }): boolean {
  if (!BARE_REFERENCE.test(input.value)) return false
  return foldName(input.value) === foldName(input.name) || EXPRESSION_CONTINUES.test(input.following)
}

/** The stream recognizer uses the identical owner rule, including its lookahead. */
export function readOwnerSecretAssignment(text: string) {
  const match = new RegExp(ASSIGNMENT.source, ASSIGNMENT.flags).exec(text)
  if (!match || match.index !== 0) return null
  const value = match[2]
  if (!isSecretAssignmentLiteral(value)) return null
  const quote = value.startsWith('\\"') || value.startsWith("\\'") ? value.slice(0, 2)
    : value[0] === '"' || value[0] === "'" ? value[0] : ""
  const endQuote = quote && value.length > 1 && value.endsWith(quote) ? quote : ""
  return { end: match[0].length, prefixLength: match[1].length, value, quote, endQuote }
}

/** Keep a public escaped opener from being mistaken for a frame-local value. */
export function ownerSecretFrameBoundaries(text: string): number[] {
  if (redactSecretLikeJsonLines(text) === text) return []
  const boundaries: number[] = []
  const pattern = new RegExp(ASSIGNMENT.source, ASSIGNMENT.flags)
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const following = text.slice(match.index + match[0].length, match.index + match[0].length + 64)
    if (isSecretAssignmentLiteral(match[2])
      && !isSecretAssignmentCodeInContext({ name: match[1].replace(/\s*=\s*$/u, ""), value: match[2], following })) {
      boundaries.push(match.index + match[1].length)
    }
  }
  for (const [rule, prefix] of [[OWNER_BARE_SK, 3], [OWNER_BARE_GHP, 4]] as const) {
    const bare = new RegExp(rule.source, rule.flags)
    for (let match = bare.exec(text); match; match = bare.exec(text)) boundaries.push(match.index + prefix)
  }
  for (const token of findNativeSecretShapes(text)) boundaries.push(token.start + token.prefixLength)
  return [...new Set(boundaries)].sort((a, b) => a - b)
}

export function redactSecretLikePlainText(text: string, options: CodevalancheSecretRedactionOptions = {}): string {
  const diagnostic = options.policy === "diagnostic"
  if (diagnostic) text = text.replace(PRIVATE_KEY, "[REDACTED]")
  for (const secret of options.knownSecrets ?? []) {
    if (secret) text = text.split(secret).join("[REDACTED]")
  }
  if (!TRIGGER.test(text)) return text
  // Error and diagnostic values are untrusted evidence, never code. Only the
  // explicit diagnostic policy bypasses the owner's model-output code checks.
  let result = text.replace(diagnostic ? DIAGNOSTIC_ASSIGNMENT : options.policy === "api" ? API_ASSIGNMENT_WITH_STYLED_MARKER : ASSIGNMENT_WITH_STYLED_MARKER, (whole: string, prefix: string, value: string, offset: number, source: string) => {
    // Re-serialization must preserve formatting around the exact public marker, not a secret prefix/suffix.
    if (!diagnostic && value.includes("[REDACTED]") && value.replace(ANSI_SGR_ANYWHERE, "") === "[REDACTED]") return whole
    if (!diagnostic && !isSecretAssignmentLiteral(value)) return whole
    const following = source.slice(offset + whole.length, offset + whole.length + 64)
    if (!diagnostic && isSecretAssignmentCodeInContext({ name: prefix.replace(/\s*=\s*$/u, ""), value, following })) return whole
    const quote = value.startsWith('\\"') || value.startsWith("\\'") ? value.slice(0, 2)
      : value[0] === '"' || value[0] === "'" ? value[0] : ""
    const endQuote = quote && value.length > 1 && value.endsWith(quote) ? quote : ""
    return `${prefix}${quote}[REDACTED]${endQuote}`
  })
  result = maskProviderTokenShapes(result, OWNER_PROVIDER_TOKENS, "[REDACTED]")
  // Every other credential shape the native redactors mask, so no surface shows one the other hides.
  result = maskNativeSecretShapes(result, "[REDACTED]")
  if (options.policy === "provider" || diagnostic) {
    result = maskProviderTokenShapes(result, diagnostic ? GOOGLE_DIAGNOSTIC_TOKENS : GOOGLE_PROVIDER_TOKENS, "[REDACTED]")
      .replace(/(?<![A-Za-z0-9_./-])1\/\/[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
      .replace(/\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[^\s'"]+/gi, "Authorization: [REDACTED]")
    // Plain diagnostics can themselves contain a JSON fragment.
    result = result.replace(/("[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|credential)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[REDACTED]"')
  } else if (options.policy === "api") {
    result = maskProviderTokenShapes(result, GOOGLE_API_TOKENS, "[REDACTED]")
  }
  return result
}

/** Copy only changed branches unless projecting evidence fields or a diagnostic record. */
export function redactSecretLikeStructure<T>(
  value: T,
  options: CodevalancheSecretRedactionOptions | "diagnostic-fields" = {},
  fieldMasks?: ReadonlyMap<string, string>,
): T {
  const diagnosticFields = options === "diagnostic-fields"
  if (typeof value === "string") {
    return (diagnosticFields ? redactAgentDiagnosticText(value) : redactSecretLikeJsonLines(value, options)) as T
  }
  if (!value || typeof value !== "object") return value
  if (Array.isArray(value)) {
    const items = value.map((item) => redactSecretLikeStructure(item, options, fieldMasks))
    return (diagnosticFields || fieldMasks || items.some((item, index) => item !== value[index]) ? items : value) as T
  }
  let changed = false
  const entries = Object.entries(value).map(([key, item]) => {
    // The diagnostic parser needs the field name when classifying a string value.
    const next = fieldMasks?.get(key) ?? (
      diagnosticFields && typeof item === "string"
        ? (JSON.parse(redactAgentDiagnosticText(JSON.stringify({ [key]: item }))) as Record<string, unknown>)[key]
        : !diagnosticFields && options.keyRule && typeof item === "string" && SECRET_JSON_KEY.test(key)
          ? "[REDACTED]" : redactSecretLikeStructure(item, options, fieldMasks)
    )
    if (next !== item) changed = true
    return [key, next]
  })
  return (diagnosticFields || fieldMasks || changed ? Object.fromEntries(entries) : value) as T
}

/** Replace JSON string VALUES in place, preserving numbers, spacing and keys. */
function redactJsonLine(line: string, options: CodevalancheSecretRedactionOptions, changed?: (start: number, end: number) => void): string {
  if (!TRIGGER.test(line) && !line.includes("\\u") && !containsKnownSecret(line, options)
    && !(options.policy === "diagnostic" && line.includes("-----"))) return line
  const start = line.search(/\S/u)
  if (start < 0 || (line[start] !== "{" && line[start] !== "[")) return redactSecretLikePlainText(line, options)
  try { JSON.parse(line) } catch { return redactSecretLikePlainText(line, options) }
  const parts: string[] = []
  let copiedUntil = 0
  let previousKey: { value: string; end: number } | null = null
  for (let index = start; index < line.length; index++) {
    if (line[index] !== '"') continue
    const opening = index
    for (index++; index < line.length; index++) {
      if (line[index] === "\\") index++
      else if (line[index] === '"') break
    }
    const end = index + 1
    const decoded = JSON.parse(line.slice(opening, end)) as string
    let next = end
    while (/\s/u.test(line[next] ?? "") && next < line.length) next++
    if (line[next] === ":") {
      previousKey = { value: decoded, end }
      continue
    }
    const secretKey = options.keyRule && previousKey && SECRET_JSON_KEY.test(previousKey.value)
      && /^\s*:\s*$/u.test(line.slice(previousKey.end, opening))
    const redacted = secretKey ? "[REDACTED]" : redactSecretLikeJsonLines(decoded, options)
    previousKey = null
    if (redacted === decoded) continue
    changed?.(opening, end)
    parts.push(line.slice(copiedUntil, opening), JSON.stringify(redacted))
    copiedUntil = end
  }
  return parts.length ? parts.join("") + line.slice(copiedUntil) : line
}

/** Only a complete valid JSON container may cross ordinary unquoted line boundaries. */
function readValidDiagnosticJsonContainerEnd(text: string, start: number): number | null {
  if (text[start] !== "{" && text[start] !== "[") return null
  const stack: string[] = []
  let quoted = false, escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === "{" || char === "[") stack.push(char)
    else if (char === "}" || char === "]") {
      if (stack.pop() !== (char === "}" ? "{" : "[")) return null
      if (stack.length) continue
      try { JSON.parse(text.slice(start, index + 1)); return index + 1 } catch { return null }
    } else if (!/[\s:,0-9.eE+\-truefalsn]/u.test(char!)) return null
  }
  return null
}

/** A complete diagnostic assignment takes priority over JSON within its value. */
function readDiagnosticAssignmentSpan(text: string, match: RegExpExecArray): { end: number; replacement: string } | null {
  let valueStart = match.index + match[1].length
  const ansiStart = valueStart
  while (text[valueStart] === "\u001b") {
    const ansi = readAnsiAt(ANSI_SGR_AT, text, valueStart)
    if (!ansi) break
    valueStart += ansi.length
  }
  const prefix = match[1] + text.slice(ansiStart, valueStart)
  if (text.startsWith("-----BEGIN", valueStart)) {
    const key = new RegExp(PRIVATE_KEY.source, "i").exec(text.slice(valueStart))
    if (key?.index === 0) return { end: valueStart + key[0].length, replacement: prefix + "[REDACTED]" }
  }
  const first = text[valueStart]
  const quote = text.startsWith('\\"', valueStart) || text.startsWith("\\'", valueStart) ? text.slice(valueStart, valueStart + 2)
    : first === '"' || first === "'" || first === "`" ? first : ""
  let end = valueStart, closed = false, keptTrailingStyle = false
  if (quote) {
    for (end += quote.length; end < text.length; end++) {
      if (text.startsWith(quote, end)) { end += quote.length; closed = true; break }
      if (text[end] === "\\") end++
    }
  } else {
    const stack: string[] = []
    let innerQuote = ""
    let trailingAnsiStart: number | null = null
    for (end = readValidDiagnosticJsonContainerEnd(text, valueStart) ?? valueStart; end < text.length; end++) {
      const char = text[end]
      // A line break ends an unquoted value; a space or `;` ends it only outside
      // an open bracket. Internal CSI and escaped newlines never end it.
      if (char === "\r" || char === "\n" || (!innerQuote && !stack.length && /[\s;]/u.test(char!))) break
      if (char === "\u001b") {
        const ansi = readAnsiAt(ANSI_CSI_AT, text, end)
        if (ansi) {
          if (ANSI_SGR.test(ansi)) trailingAnsiStart ??= end
          else trailingAnsiStart = null
          end += ansi.length - 1
          continue
        }
      }
      trailingAnsiStart = null
      if (char === "\\") {
        if (text[end + 1] === "\r") end += text[end + 2] === "\n" ? 2 : 1
        else if (text[end + 1] === "\n") end++
        else if (!(text[end + 1] === "\u001b" && readAnsiAt(ANSI_CSI_AT, text, end + 1) !== null)) end++
        continue
      }
      if (innerQuote) { if (char === innerQuote) innerQuote = ""; continue }
      if (char === '"' || char === "'" || char === "`") { if (!stack.length) break; innerQuote = char }
      else if (char === "{" || char === "[" || char === "(") stack.push(char)
      else if (char === "}" || char === "]" || char === ")") stack.pop()
    }
    if (trailingAnsiStart !== null) { end = trailingAnsiStart; keptTrailingStyle = true }
  }
  if (end === valueStart) return null
  const delimiter = quote === "`" ? "" : quote
  // Colour codes inside a masked unquoted value still apply after it: unless the
  // value's own trailing codes stay outside the mask, they follow the marker so
  // a closing reset is kept and the colour never bleeds into the line.
  const styles = quote || keptTrailingStyle ? "" : (text.slice(valueStart, end).match(ANSI_SGR_ANYWHERE) ?? []).join("")
  return { end: Math.min(end, text.length), replacement: prefix + delimiter + "[REDACTED]" + (closed ? delimiter : "") + styles }
}

/** Valid JSON fragments can sit beside native prose, code/Error prefixes or NDJSON frames. */
function redactDiagnosticJsonFragments(text: string, options: CodevalancheSecretRedactionOptions): string {
  const parts: string[] = []
  const stack: string[] = []
  let start = -1, copiedUntil = 0, quoted = false, escaped = false
  // The search runs over the whole text, so word boundaries are the text's own.
  // A name right after a colour code or a masked span has no boundary there;
  // a sticky read at that exact offset admits it. Neither copies the remainder:
  // re-searching a slice after every colour code was quadratic.
  const labels = new RegExp(DIAGNOSTIC_ASSIGNMENT_PREFIX_SOURCE, "gi")
  const labelsAt = new RegExp(DIAGNOSTIC_ASSIGNMENT_PREFIX_SOURCE.replace(/^\\b/u, ""), "iy")
  const assignmentAt = (offset: number) => { labelsAt.lastIndex = offset; return labelsAt.exec(text) }
  const nextAssignment = (offset: number) => { labels.lastIndex = offset; return labels.exec(text) }
  let assignment = assignmentAt(0) ?? nextAssignment(0)
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (start < 0) {
      if (char === "\u001b") {
        const ansi = readAnsiAt(ANSI_CSI_AT, text, index)
        if (ansi) { index += ansi.length - 1; assignment = assignmentAt(index + 1) ?? assignment; continue }
      }
      if (assignment && assignment.index < index) assignment = nextAssignment(index)
      if (assignment?.index === index) {
        const span = readDiagnosticAssignmentSpan(text, assignment)
        if (span) {
          parts.push(redactSecretLikePlainText(text.slice(copiedUntil, index), options), span.replacement)
          copiedUntil = span.end
          index = span.end - 1
          assignment = assignmentAt(span.end) ?? nextAssignment(span.end)
          continue
        }
      }
      if (char !== "{" && char !== "[") continue
      start = index
    }
    if (quoted) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === "{" || char === "[") stack.push(char)
    // A prose/ANSI bracket is not a JSON container. Resume at a later opener
    // when an unquoted byte cannot belong to JSON, without removing native bytes.
    else if (!/[\s\]:,0-9.eE+\-truefalsn}]/u.test(char!)) { stack.length = 0; start = -1 }
    else if (char === "}" || char === "]") {
      if (stack.pop() !== (char === "}" ? "{" : "[")) { stack.length = 0; start = -1; continue }
      if (stack.length) continue
      const fragment = text.slice(start, index + 1)
      try {
        JSON.parse(fragment)
        parts.push(redactSecretLikePlainText(text.slice(copiedUntil, start), options), redactJsonLine(fragment, options))
        copiedUntil = index + 1
      } catch { /* Unstructured diagnostic text keeps the strict plain rule. */ }
      start = -1
    }
  }
  return parts.join("") + redactSecretLikePlainText(text.slice(copiedUntil), options)
}

/** Stream projection coordinates use the same complete JSON string-value walk. */
export function readOwnerSecretJsonChanges(line: string, knownSecrets: readonly string[]) {
  const changes: { start: number; end: number }[] = []
  const text = redactJsonLine(line, { knownSecrets }, (start, end) => changes.push({ start, end }))
  return { text, changes }
}

/** Complete native frames remain JSON; undecoded partial/plain chunks stay text. */
export function redactSecretLikeJsonLines(chunk: string, options: CodevalancheSecretRedactionOptions = {}): string {
  // Decode diagnostic fragments before PEM matching or clipping. Prefixes do
  // not disable value decoding, and quoted prose cannot masquerade as a key.
  if (options.policy === "diagnostic") return redactDiagnosticJsonFragments(chunk, options)
  if (!TRIGGER.test(chunk) && !chunk.includes("\\u") && !containsKnownSecret(chunk, options)) return chunk
  return chunk.split("\n").map((line) => redactJsonLine(line, options)).join("\n")
}

/** Mask diagnostics before another policy can consume a private-key header. */
export function redactAgentDiagnosticText(text: string, knownSecrets?: readonly string[]): string {
  return redactSecretLikeJsonLines(text, {
    policy: "diagnostic",
    keyRule: true,
    knownSecrets: Array.isArray(knownSecrets) ? knownSecrets : undefined,
  })
}

function containsKnownSecret(text: string, options: CodevalancheSecretRedactionOptions): boolean {
  return (options.knownSecrets ?? []).some(secret => Boolean(secret)
    && (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1))))
}
