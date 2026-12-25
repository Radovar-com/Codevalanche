import { secretShapeSource } from "../../codevalanche/redaction/secretShapes.ts"

/**
 * The one pipeline every diagnostic byte passes through.
 *
 * Two halves. `redactCodevalancheDiagnosticText` rewrites; `scanCodevalancheDiagnosticSecrets`
 * audits. They share rule SHAPES but not rule EXCUSES: the rewrite is allowed
 * to skip text it already produced, the audit is allowed to skip nothing. The
 * audit strips Codevalanche's own placeholders by their exact grammar first and
 * then looks with no guard at all, so a rewrite that let something through
 * cannot talk the gate into agreeing.
 *
 * Every replacement is a fixed string. Nothing here is random, keyed, or
 * time-dependent, so the same input always produces the same bytes.
 */

export type CodevalancheDiagnosticSecretKind =
  | "private_key"
  | "jwt"
  | "provider_key"
  | "authorization"
  | "cookie"
  | "url_userinfo"
  | "query_credential"
  | "assignment"
  | "email"
  | "high_entropy"
  | "unsafe"

export type CodevalancheDiagnosticRedactionFinding = {
  /** Which rule fired. Never the value it fired on. */
  readonly kind: CodevalancheDiagnosticSecretKind
  /** A stable, value-free label: the rule, or the sensitive key word it matched. */
  readonly hint: string
}

export type CodevalancheDiagnosticRedactionResult = {
  readonly text: string
  readonly findings: readonly CodevalancheDiagnosticRedactionFinding[]
}

export const CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX = "[redacted:"
/** How a redaction marker looks in the file, for the Settings preview. */
export const CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_EXAMPLE = `${CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX}…]`

export const CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER = "<home>"

export const CODEVALANCHE_PROVIDER_SECRET_PATTERN_SOURCE = [
  secretShapeSource(true),
  // The export also masks public Stripe identifiers and AWS role/user IDs.
  String.raw`pk_(?:live|test)_[A-Za-z0-9]{8,}`,
  String.raw`(?:AROA|AIDA)[0-9A-Z]{12,}`,
].join("|")

const KINDS: readonly CodevalancheDiagnosticSecretKind[] = [
  "private_key", "jwt", "provider_key", "authorization", "cookie",
  "url_userinfo", "query_credential", "assignment", "email", "high_entropy", "unsafe",
]

/**
 * The EXACT grammar Codevalanche emits.
 *
 * An earlier version guarded on the open prefix `[redacted:`, which meant any
 * value merely starting with those characters disarmed five rules — and,
 * because the audit ran the same table, the export gate too. Codevalanche's own
 * output is full of these markers, so pasting a preview back into the report
 * box was enough to immunise every secret on those lines.
 */
const PLACEHOLDER_SOURCE = String.raw`\[redacted:(?:${KINDS.join("|")})\]`
/**
 * What the audit removes before it looks.
 *
 * The separator whitespace and any quotes go with the placeholder. Leaving
 * `KEY="` or `header%3A%20` behind hands the audit a value it will flag —
 * `%20` is not whitespace to a character class, and a lone quote is a
 * perfectly good bare value.
 */
const PLACEHOLDER_PATTERN = new RegExp(
  String.raw`(?:[ \t]|%20)*["']?${PLACEHOLDER_SOURCE}["']?(?:[ \t]|%20)*`,
  "g",
)

/** Whitespace, or the percent-encoding of it. */
const SPACE = String.raw`(?:[ \t]|%20)*`
const COLON_OR_EQUALS = String.raw`(?::|=|%3A|%3D)`
const HEADER_SPACE = String.raw`(?:(?:[ \t]|%20)|\r?\n[ \t]+)*`
const QUERY_SEPARATOR = String.raw`(?:[?&]|%3F|%26|%253F|%2526)`
const QUERY_EQUALS = String.raw`(?:=|%3D|%253D)`
const QUERY_VALUE = String.raw`(?:(?![&\s"'<>]|%26|%2526).)+`

/**
 * Lets the rewrite skip its own output — and only its own output.
 *
 * It has to tolerate exactly the whitespace the separators do, encoded forms
 * included. When it only skipped literal spaces, a separator that declined to
 * absorb a trailing `%20` left the guard looking at `%20[redacted:…]`, which
 * it did not recognise — so a rule ate part of another rule's placeholder.
 */
const NOT_PLACEHOLDER = String.raw`(?!${SPACE}["']?${PLACEHOLDER_SOURCE})`

const SENSITIVE_KEY_WORD = String.raw`(?:api[_-]?keys?|apikeys?|secrets?|tokens?|passwords?|passwd|pwd|passphrase|credentials?|authorization|auth|private|access[_-]?key|client[_-]?secret|signing[_-]?key|session[_-]?key|session[_-]?id|refresh|cookie|bearer|signature|keys?|dsn|connection[_-]?string|seed[_-]?phrase|mnemonic)`

const SENSITIVE_KEY_PATTERN = new RegExp(SENSITIVE_KEY_WORD, "i")

/**
 * Keys whose VALUE is user content rather than a credential. Shape rules
 * cannot recognise a prompt, so structured redaction names them instead.
 */
const USER_CONTENT_KEY_PATTERN =
  /(?:prompt|content|clipboard|transcript|conversation|requestBody|responseBody|fileBytes|fileText)|^(?:body|message|messages|text|input|output|completion|diff|patch|source)$/i

/**
 * A whole field is capped here only as a last defence; callers clip their own
 * fields AFTER redaction, which is the order that matters — clipping first
 * chops the tail off a key and leaves a verbatim prefix behind.
 */
const MAX_TEXT_LENGTH = 256 * 1024
/** Rules run over at most this much text at a time, so no input is quadratic. */
const MAX_CHUNK_CHARS = 4000
const MAX_OBJECT_ENTRIES = 100
const MAX_ARRAY_ITEMS = 100
const MAX_DEPTH = 12

function placeholder(kind: CodevalancheDiagnosticSecretKind): string {
  return `${CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX}${kind}]`
}

const COUNTERFEIT_CANDIDATE = /\[redacted:[^\]\r\n]{0,64}\]/g
const VALID_PLACEHOLDER_EXACT = new RegExp(`^${PLACEHOLDER_SOURCE}$`)

/**
 * Strips the brackets off anything wearing Codevalanche's marker that Codevalanche did
 * not write.
 *
 * Without this, a counterfeit like `[redacted:z]` does damage twice: rules
 * that keep a prefix stop at its `]`, so only part of the value is replaced.
 * Disarming it here means every rule downstream sees ordinary text.
 */
function neutralizeCounterfeitPlaceholders(text: string): string {
  return text.replace(COUNTERFEIT_CANDIDATE, (match) => (
    VALID_PLACEHOLDER_EXACT.test(match) ? match : match.replace(/[[\]]/g, "")
  ))
}

type RuleSpec = {
  readonly kind: CodevalancheDiagnosticSecretKind
  /** Built per table so the audit can drop the rewrite's placeholder excuse. */
  readonly build: (guard: string) => RegExp
  readonly replace: (match: string, ...groups: string[]) => string
  readonly hint?: (match: string, ...groups: string[]) => string
  /** Lets a rule decline a match it recognises as a false positive. */
  readonly accept?: (match: string, ...groups: string[]) => boolean
  /** Spans lines; must see the whole document rather than one chunk. */
  readonly multiline?: boolean
}

function keepPrefix(kind: CodevalancheDiagnosticSecretKind) {
  return (_match: string, prefix: string) => `${prefix}${placeholder(kind)}`
}

function safeHint(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 40)
}

/**
 * A run of base64/hex-ish characters long enough to be a credential. The
 * classifier decides which runs are actually opaque, because a git commit and
 * a deep source path both live in this character set.
 */
function isOpaqueHighEntropyRun(run: string): boolean {
  if (/^[0-9a-f]+$/i.test(run)) return run.length >= 48
  // Three or more separators reads as a path, not a key. Two is where AWS
  // secret access keys live, so the line is drawn deliberately above them.
  if ((run.match(/\//g) || []).length >= 3) return false
  const classes = [/[a-z]/.test(run), /[A-Z]/.test(run), /[0-9]/.test(run)]
    .filter(Boolean).length
  if (classes >= 3) return true
  return classes >= 2 && run.endsWith("=")
}

const RULE_SPECS: readonly RuleSpec[] = [
  // Header rules run FIRST, and the order is load-bearing. A shape rule that
  // reached `Bearer sk-ant-…` ahead of them would leave the word `Bearer` in
  // front of a placeholder, and the header rule would then swallow only part
  // of its own output — producing text the audit pass still flags.
  {
    kind: "authorization",
    build: (guard) => new RegExp(
      String.raw`(\bauthorization${SPACE}${COLON_OR_EQUALS}${HEADER_SPACE})${guard}["']?[^\s,;}\]][^\r\n,;}\]]*`,
      "gi",
    ),
    replace: keepPrefix("authorization"),
    hint: () => "authorization_header",
  },
  {
    kind: "cookie",
    build: (guard) => new RegExp(
      String.raw`(\b(?:set-)?cookie${SPACE}${COLON_OR_EQUALS}${HEADER_SPACE})${guard}["']?[^\s}\]][^\r\n}\]]*`,
      "gi",
    ),
    replace: keepPrefix("cookie"),
    hint: () => "cookie_header",
  },
  {
    kind: "private_key",
    // PGP calls it a BLOCK; OpenSSH and PKCS#8 do not. All three are the same
    // thing to anyone who finds one in a support bundle.
    build: () => /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)/gi,
    replace: () => placeholder("private_key"),
    hint: () => "pem_block",
    multiline: true,
  },
  {
    kind: "jwt",
    build: () => /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: () => placeholder("jwt"),
    hint: () => "jwt",
  },
  {
    kind: "provider_key",
    // Case-insensitive, and the thresholds sit below the shortest real key of
    // each family rather than at a comfortable typical length.
    build: () => new RegExp(CODEVALANCHE_PROVIDER_SECRET_PATTERN_SOURCE, "gi"),
    replace: () => placeholder("provider_key"),
    hint: () => "provider_key",
  },
  {
    kind: "url_userinfo",
    build: (guard) => new RegExp(
      // Same anchoring reason as the email rule: an unbounded scheme class
      // retried from every offset turned a long dotted token run quadratic.
      String.raw`(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*://)${guard}[^\s/@:]+:[^\s/@]+@`,
      "gi",
    ),
    replace: (_match, scheme: string) => `${scheme}${placeholder("url_userinfo")}@`,
    hint: () => "url_userinfo",
  },
  {
    kind: "query_credential",
    build: (guard) => new RegExp(
      String.raw`(${QUERY_SEPARATOR}(?:access_token|refresh_token|id_token|api[_-]?key|apikey|token|code|secret|password|passwd|pwd|signature|sig|key|auth|session|state)${QUERY_EQUALS})${guard}${QUERY_VALUE}`,
      "gi",
    ),
    replace: keepPrefix("query_credential"),
    hint: (_match, prefix: string) => safeHint(prefix),
  },
  {
    kind: "assignment",
    // A recovery phrase is a sentence, not a token. The general assignment
    // rule stops at the first space and would publish eleven of the twelve
    // words, which is not meaningfully better than publishing all twelve.
    build: (guard) => new RegExp(
      String.raw`(?<![A-Za-z0-9_.\-])([A-Za-z0-9_.\-]{0,32}?(?:mnemonic|seed[_-]?phrase|recovery[_-]?phrase|passphrase)[A-Za-z0-9_.\-]{0,32})(["']?${SPACE}${COLON_OR_EQUALS}${SPACE})${guard}[^\r\n]+`,
      "gi",
    ),
    replace: (_match, key: string, separator: string) =>
      `${key}${separator}${placeholder("assignment")}`,
    hint: () => "recovery_phrase",
  },
  {
    kind: "assignment",
    // The rule above needs `key<separator>value`. A user describing the
    // problem in their own words does not write one: "my seed is abandon
    // ability able …" carries no colon, and `seed[_-]?phrase` does not even
    // match "seed phrase" with an ordinary space in it. Both forms reached
    // summary.md intact.
    //
    // Shape alone cannot close it — an ordinary sentence like "could not find
    // the file that the agent asked for and then the run failed" is fifteen
    // consecutive lowercase words and would be redacted as a mnemonic. So the
    // signal is BOTH: a recovery keyword, and within a short window of it the
    // shape a BIP-39 phrase always has — eleven to twenty-four space-separated
    // lowercase words of three to eight letters.
    //
    // Every quantifier is bounded and the glue between the two is lazy and
    // capped, so this cannot repeat the quadratic incident the rules above
    // were rewritten to fix.
    build: (guard) => new RegExp(
      String.raw`(?<![A-Za-z0-9_.\-])((?:mnemonic|seed(?:[ _-]?phrase)?|recovery(?:[ _-]?phrase)?|passphrase|backup[ _-]?phrase)[^\r\n]{0,24}?)${guard}((?:[a-z]{3,8} ){10,23}[a-z]{3,8})`,
      "gi",
    ),
    replace: (_match, lead: string) => `${lead}${placeholder("assignment")}`,
    hint: () => "recovery_phrase",
  },
  {
    kind: "assignment",
    // The key is ANCHORED and its surrounding runs are bounded. The previous
    // shape opened with an unbounded `[A-Za-z0-9_.-]*` before a 20-branch
    // alternation inside the same class, which made a plain `auth_auth_auth…`
    // run quadratic: 4 KB of it took four seconds, and one request could carry
    // five such fields.
    build: (guard) => new RegExp(
      String.raw`(?<![A-Za-z0-9_.\-])([A-Za-z0-9_.\-]{0,64}?${SENSITIVE_KEY_WORD}[A-Za-z0-9_.\-]{0,64})(["']?${SPACE}${COLON_OR_EQUALS}${SPACE})${guard}("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;)}\]]+)`,
      "gi",
    ),
    // A boolean or null is a fact about the credential, not the credential.
    // "hasApiKey: false" is exactly the line a support reader needs.
    accept: (_match, _key: string, _separator: string, value: string) =>
      !/^(true|false|null)$/i.test(value.trim()),
    replace: (_match, key: string, separator: string) => `${key}${separator}${placeholder("assignment")}`,
    // Only the sensitive WORD, never the document around it. The hint used to
    // carry whatever preceded the key, which could be 32 hex characters of the
    // very value being flagged — and findings ship in an error response.
    hint: (_match, key: string) => safeHint(SENSITIVE_KEY_PATTERN.exec(key)?.[0] ?? "assignment"),
  },
  {
    kind: "email",
    // The leading lookbehind is load-bearing, not cosmetic: without it the
    // local-part `+` is retried from every offset of a long token run, which
    // made an 8 KB field with no `@` in it take half a second.
    build: () => /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    replace: () => placeholder("email"),
    hint: () => "email_address",
  },
  {
    kind: "high_entropy",
    build: () => /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{40,}(?![A-Za-z0-9+/=_-])/g,
    accept: (match: string) => isOpaqueHighEntropyRun(match),
    replace: () => placeholder("high_entropy"),
    hint: () => "opaque_run",
  },
]

type CompiledRule = RuleSpec & { readonly pattern: RegExp; readonly groupCount: number }

function compile(guard: string): readonly CompiledRule[] {
  return RULE_SPECS.map((spec) => {
    const pattern = spec.build(guard)
    // Exact capture-group count, so the replacer never mistakes String.replace's
    // trailing `offset`/`whole string` arguments for a captured group.
    const groupCount = new RegExp(`${pattern.source}|`).exec("")!.length - 1
    return { ...spec, pattern, groupCount }
  })
}

/** The rewrite may skip its own output. */
const REWRITE_RULES = compile(NOT_PLACEHOLDER)
/** The audit may skip nothing. */
const AUDIT_RULES = compile("")

function applyRule(
  text: string,
  rule: CompiledRule,
  collect: ((finding: CodevalancheDiagnosticRedactionFinding) => void) | null,
): string {
  // A fresh RegExp per pass: the shared `g` instances carry lastIndex, and a
  // module-level table used by two concurrent callers would skip matches.
  const pattern = new RegExp(rule.pattern.source, rule.pattern.flags)
  return text.replace(pattern, (match, ...rest) => {
    const groups = rest.slice(0, rule.groupCount).map((entry) => (
      typeof entry === "string" ? entry : ""
    ))
    if (rule.accept && !rule.accept(match, ...groups)) return match
    collect?.({ kind: rule.kind, hint: rule.hint ? rule.hint(match, ...groups) : rule.kind })
    return rule.replace(match, ...groups)
  })
}

/**
 * Groups complete lines without splitting credential context.
 *
 * Indented continuation lines stay with their header: HEADER_SPACE accepts
 * folded values, so a chunk boundary must not separate them from the key.
 */
function chunkByLines(text: string): string[] {
  if (text.length <= MAX_CHUNK_CHARS) return [text]
  const chunks: string[] = []
  let current = ""
  for (const line of text.split(/(?<=\n)(?![ \t])/)) {
    if (line.length >= MAX_CHUNK_CHARS) {
      if (current) { chunks.push(current); current = "" }
      // Whitespace can be part of a quoted credential or header value.
      // Keep the line intact so every rule sees its key and complete value.
      chunks.push(line)
      continue
    }
    if (current.length + line.length > MAX_CHUNK_CHARS) { chunks.push(current); current = "" }
    current += line
  }
  if (current) chunks.push(current)
  return chunks
}

function applyRules(
  input: string,
  rules: readonly CompiledRule[],
  collect: ((finding: CodevalancheDiagnosticRedactionFinding) => void) | null,
): string {
  // Multi-line rules see the whole document; a PEM block spans lines by
  // definition and would survive a chunked pass.
  let text = input
  for (const rule of rules) {
    if (rule.multiline) text = applyRule(text, rule, collect)
  }
  return chunkByLines(text)
    .map((chunk) => {
      let piece = chunk
      for (const rule of rules) {
        if (!rule.multiline) piece = applyRule(piece, rule, collect)
      }
      return piece
    })
    .join("")
}

// The home folder's account name. A Windows name may hold spaces, so nothing
// says where it ends unless a separator, a prompt's `>` or a closing quote
// follows. Without one the next two words go too, whatever their language, and
// the capitalised ones after them: a lost word is better than a shown name.
const HOME_WORD = String.raw`(?:[^\\/"'<>\s:;,|=+*?()\[\]{}` + "`" + String.raw`]|'(?=[\p{L}\p{N}]))+`
/** What Windows allows in a name; read only where a separator proves it is one. */
const HOME_LOOSE_WORD = String.raw`(?:[^\\/"'<>\s:|*?()` + "`" + String.raw`]|'(?=[\p{L}\p{N}]))+`
const HOME_SPACE = String.raw`[ \t\u00a0]+`
const HOME_BRACKETS = String.raw`\(${HOME_WORD}(?:${HOME_SPACE}${HOME_WORD}){0,3}\)`
const HOME_PARTICLES = String.raw`(?:(?:al|af|av|bin|bint|ben|ibn|da|das|de|del|della|den|der|des|di|do|dos|du|e|el|i|la|le|san|ten|ter|van|von|y|zu|zur)${HOME_SPACE}){0,2}`
const HOME_NEXT = String.raw`(?:${HOME_SPACE}(?!E(?:NOENT|ACCES|PERM|EXIST|NOTDIR|BUSY|INVAL)\b)${HOME_PARTICLES}(?:${HOME_WORD}|${HOME_BRACKETS}))`
const HOME_CAPITALISED = String.raw`(?:${HOME_SPACE}(?!E(?:NOENT|ACCES|PERM|EXIST|NOTDIR|BUSY|INVAL)\b)${HOME_PARTICLES}(?=\p{Lu})${HOME_WORD})`
const homeBefore = (word: string) => String.raw`(?:[ \t\u00a0]*${HOME_BRACKETS}|${HOME_SPACE}${word}){0,5}(?=[\\/>])`
// Up to a separator, a quote or the end of the text, 1.1.90 hid all that
// follows. A longer name could stand there, so it stays hidden.
const HOME_REST = String.raw`(?:(?:(?![A-Za-z]:[\\/])[^\\/"<>\r\n])*(?=[\\/"]|[A-Za-z]:[\\/]|<home>|$))?`
const ANY_CASE_USERS = String.raw`[Uu][Ss][Ee][Rr][Ss]`
const WINDOWS_USERS = String.raw`(?:[A-Za-z]:(?:\\+|\/)${ANY_CASE_USERS}|\\+${ANY_CASE_USERS}|(?<=\/[A-Za-z])\/${ANY_CASE_USERS}|\/Users)(?:\\+|\/)`
/** `"C:\Users\ana maria"`: the quotes say where the name ends. */
const QUOTED_HOME = new RegExp(String.raw`(?<=(["'` + "`" + String.raw`]))(?:${WINDOWS_USERS}|\/home\/)${HOME_LOOSE_WORD}(?:[ \t\u00a0]*${HOME_BRACKETS}|${HOME_SPACE}${HOME_LOOSE_WORD}){0,5}(?=\\?\1)${HOME_REST}`, "gu")
const WINDOWS_HOME = new RegExp(String.raw`${WINDOWS_USERS}(?:(?:${HOME_LOOSE_WORD}|${HOME_BRACKETS})${homeBefore(HOME_LOOSE_WORD)}|(?:${HOME_WORD}|${HOME_BRACKETS})(?:${HOME_NEXT}{1,2}${HOME_CAPITALISED}{0,3})?)${HOME_REST}`, "gu")
/** A Linux name holds no spaces, so it ends at one; a capitalised word is still
 * taken. `/users/` in lower case is mostly a URL and is read the same way. */
const UNIX_HOME = new RegExp(String.raw`\/(?:home|${ANY_CASE_USERS})\/${HOME_WORD}(?:${homeBefore(HOME_WORD)}|${HOME_CAPITALISED}{1,4})?${HOME_REST}`, "gu")

/**
 * Personal paths are normalised rather than masked: support needs to know the
 * app failed under `Developer/app`, and never needs to know whose machine it
 * was. Runs before the entropy rule so a deep path is already shortened by
 * the time it is measured.
 */
function normalizeCodevalancheDiagnosticPaths(text: string): string {
  return text
    .replace(QUOTED_HOME, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(WINDOWS_HOME, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(UNIX_HOME, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(/(?:[A-Za-z](?:%3A|%253A))?(?:(?:%5C|%255C|%2F|%252F))+Users(?:(?:%5C|%255C|%2F|%252F))+(?:(?!(?:%5C|%255C|%2F|%252F|%22|%2522))[A-Za-z0-9%._~!'()*+-])+/gi, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(
      /[A-Za-z](?:%3A|%253A)(?:%5C|%255C)Users(?:%5C|%255C)[A-Za-z0-9._~-]+/gi,
      CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER,
    )
    .replace(
      /(?:%2F|%252F)Users(?:%2F|%252F)[A-Za-z0-9._~-]+/gi,
      CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER,
    )
    .replace(
      /(?:%2F|%252F)home(?:%2F|%252F)[A-Za-z0-9._~-]+/gi,
      CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER,
    )
    .replace(
      /(?:%2F|%252F)(?:var(?:%2F|%252F))?root(?=(?:%2F|%252F)|[\s"'<>:,)\]]|$)/gi,
      CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER,
    )
    .replace(
      /(?:(?:%5C|%255C)){2}[A-Za-z0-9._~-]+(?:%5C|%255C)[A-Za-z0-9._~-]+(?:(?:%5C|%255C)[A-Za-z0-9._~-]+)?/gi,
      "<network-path>",
    )
    .replace(/\/(?:var\/)?root(?=[/\s"'<>:,)\]]|$)/g, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(/\/Users\/[^/\s"'<>:,)\]]+/g, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(/\/home\/[^/\s"'<>:,)\]]+/g, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    // A UNC path names a server, a share AND an account. None of the three is
    // something a support reader needs.
    .replace(/\\\\[^\\\s"'<>,)\]]+\\[^\\\s"'<>,)\]]+(?:\\[^\\\s"'<>,)\]]+)?/g, "<network-path>")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'<>,)\]]+/g, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
    .replace(/\\Users\\[^\\\s"'<>,)\]]+/g, CODEVALANCHE_DIAGNOSTIC_HOME_PLACEHOLDER)
}

export function redactCodevalancheDiagnosticText(input: unknown): CodevalancheDiagnosticRedactionResult {
  const raw = typeof input === "string" ? input : String(input ?? "")
  // One rule-sized lookahead keeps a credential crossing the output ceiling
  // intact for matching. The cap is applied only after rewrite, so neither a
  // secret nor one of our own placeholders can be chopped into a clean-looking
  // prefix.
  const bounded = raw.length > MAX_TEXT_LENGTH
    ? raw.slice(0, MAX_TEXT_LENGTH + MAX_CHUNK_CHARS)
    : raw
  const findings: CodevalancheDiagnosticRedactionFinding[] = []
  const rewritten = applyRules(
    normalizeCodevalancheDiagnosticPaths(neutralizeCounterfeitPlaceholders(bounded)),
    REWRITE_RULES,
    (finding) => findings.push(finding),
  )
  let text = rewritten
  if (text.length > MAX_TEXT_LENGTH) {
    let head = text.slice(0, MAX_TEXT_LENGTH)
    const marker = head.lastIndexOf(CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX)
    if (marker > head.lastIndexOf("]")) head = head.slice(0, marker)
    text = `${head}…`
  }
  return { text, findings }
}

/**
 * The audit half, and deliberately not a re-run of the rewrite.
 *
 * Codevalanche's own placeholders are removed by their exact grammar — replaced
 * with a newline, which every value class already treats as a terminator — and
 * what remains is examined with no placeholder excuse available to any rule.
 * The export gate turns a non-empty result into a refusal.
 */
export function scanCodevalancheDiagnosticSecrets(
  text: string,
): readonly CodevalancheDiagnosticRedactionFinding[] {
  const findings: CodevalancheDiagnosticRedactionFinding[] = []
  const stripped = neutralizeCounterfeitPlaceholders(text).replace(PLACEHOLDER_PATTERN, "\n")
  applyRules(stripped, AUDIT_RULES, (finding) => findings.push(finding))
  return findings
}

/**
 * Redact, then audit, and give up the whole field rather than publish text the
 * audit still objects to. Used wherever redacted text is about to be stored,
 * rendered or exported — so a rule gap costs one unreadable field instead of
 * a leak.
 */
export function redactCodevalancheDiagnosticTextStrict(input: unknown): string {
  const redacted = redactCodevalancheDiagnosticText(input)
  return scanCodevalancheDiagnosticSecrets(redacted.text).length > 0
    ? placeholder("unsafe")
    : redacted.text
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || USER_CONTENT_KEY_PATTERN.test(key.trim()) && !/^content[-_]?(?:type|length|encoding|disposition)$/i.test(key)
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "string") return redactCodevalancheDiagnosticTextStrict(value)
  if (typeof value === "function" || typeof value === "symbol") return "[unsupported]"
  if (depth >= MAX_DEPTH) return "[depth-limited]"

  const objectValue = value as object
  if (seen.has(objectValue)) return "[circular]"
  seen.add(objectValue)
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS)
        .map((item) => redactValue(item, depth + 1, seen))
      if (value.length > MAX_ARRAY_ITEMS) items.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`)
      return items
    }
    if (value instanceof Date) return value.toISOString()
    if (value instanceof Error) {
      return {
        name: redactCodevalancheDiagnosticTextStrict(value.name),
        message: redactCodevalancheDiagnosticTextStrict(value.message),
      }
    }
    const output: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_OBJECT_ENTRIES)) {
      const safeKey = redactCodevalancheDiagnosticTextStrict(key)
      output[safeKey] = isSensitiveKey(key)
        ? placeholder("assignment")
        : redactValue(entry, depth + 1, seen)
    }
    return output
  } finally {
    seen.delete(objectValue)
  }
}

/**
 * Structured redaction. Key names decide first — a field called `refreshToken`
 * is a secret whether it holds a JWT or the number 7, and a field called
 * `prompt` is the user's work whatever it holds — and only then does the text
 * pipeline look at what is left.
 */
export function redactCodevalancheDiagnosticValue(value: unknown): unknown {
  return redactValue(value, 0, new WeakSet<object>())
}

/**
 * Keeps an identifier recognisable without publishing all of it. Used where a
 * correlation id is useful to a support reader but the full value is not.
 */
export function maskCodevalancheDiagnosticIdentifier(identifier: string): string {
  const trimmed = identifier.trim()
  if (!trimmed) return ""
  if (trimmed.length <= 8) return trimmed
  return `${trimmed.slice(0, 8)}…`
}
