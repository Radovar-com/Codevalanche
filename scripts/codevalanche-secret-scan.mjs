#!/usr/bin/env node
// Codevalanche secret scan: stops a commit (or a CI range) that adds a key.
//
// Check staged files before a commit, including diagnostics that can capture environment variables.
//
//   node scripts/codevalanche-secret-scan.mjs --staged        (pre-commit hook)
//   node scripts/codevalanche-secret-scan.mjs --range A..B    (CI: commits in a push/PR)
//   node scripts/codevalanche-secret-scan.mjs --files a b c   (whole files)
//
// Only ADDED lines are checked, so old history does not block new work. The
// finding prints the file, line and kind, never the secret itself.
//
// A line that is a deliberate fake (a test fixture) can carry the marker
// `secret-scan: allow` on the same line. Prefer building fake tokens at run
// time (prefix + body) so no marker is needed.
//
// No dependency beyond Node itself and git.

import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"

const ALLOW_MARKER = "secret-scan: allow"

// These are the same vendor shapes used by the app. A scan may retain a
// higher confidence threshold and its stable finding label for each shape.
const { shapes, bodyClasses } = JSON.parse(readFileSync(
  new URL("../contracts/redaction/shapes.json", import.meta.url),
  "utf8",
))
const sourcesByKind = new Map()
for (const shape of shapes) {
  if (shape.scanKind === null) continue
  const kind = shape.scanKind ?? shape.name
  const body = bodyClasses[shape.body]
  const prefix = shape.prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const bodyEnd = shape.max === null ? "" : `(?!${body})`
  const source = `${prefix}${body}{${shape.scanMin ?? shape.min},${shape.max ?? ""}}${bodyEnd}`
  const sources = sourcesByKind.get(kind) ?? []
  sources.push(source)
  sourcesByKind.set(kind, sources)
}

export const RULES = [
  ...Array.from(sourcesByKind, ([kind, sources]) => ({
    kind,
    re: new RegExp(`(?<![A-Za-z0-9_])(?:${sources.join("|")})`, "g"),
  })),
  { kind: "private-key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: "supabase-service-role-jwt", test: serviceRoleJwt },
  { kind: "token-in-url", re: /https?:\/\/[^\s/:@]+:[^\s/@]{12,}@/g },
]

function serviceRoleJwt(line) {
  const found = line.match(/eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g) || []
  for (const jwt of found) {
    try {
      const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"))
      if (payload && (payload.role === "service_role" || payload.role === "supabase_admin")) return true
    } catch {
      // not a JWT
    }
  }
  return false
}

// Placeholders people write in docs; a match made only of these is not a key.
const PLACEHOLDER = /(?:x{8,}|X{8,}|\.{3}|…|<[^>]*>|\$\{|EXAMPLE|example|REDACTED|redacted|your[_-]?(?:token|key))/

export function scanLine(line) {
  if (line.includes(ALLOW_MARKER)) return []
  const kinds = []
  for (const rule of RULES) {
    if (rule.test) {
      if (rule.test(line)) kinds.push(rule.kind)
      continue
    }
    for (const [value] of line.matchAll(rule.re)) {
      if (rule.kind !== "private-key" && PLACEHOLDER.test(value)) continue
      kinds.push(rule.kind)
      break
    }
  }
  return kinds
}

// Files that must never be committed whatever their content.
const FORBIDDEN_NAMES = [
  /(^|\/)\.env(\.[^/]*)?$/,
  /(^|\/)[^/]*\.pem$/,
  /(^|\/)[^/]*\.p12$/,
  /(^|\/)[^/]*\.pfx$/,
  /(^|\/)id_(rsa|ed25519|ecdsa)$/,
]
const ALLOWED_NAMES = [/\.env\.example$/, /\.env\.sample$/, /-public\.pem$/, /(^|\/)tests?\/fixtures\//]

export function forbiddenName(path) {
  if (ALLOWED_NAMES.some((re) => re.test(path))) return false
  return FORBIDDEN_NAMES.some((re) => re.test(path))
}

// Parse `git diff -U0` output into { path, line, text } for added lines.
export function addedLines(diff) {
  const out = []
  let path = null
  let lineNo = 0
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      path = raw === "+++ /dev/null" ? null : raw.slice(4).replace(/^b\//, "")
      continue
    }
    if (raw.startsWith("@@")) {
      const m = raw.match(/\+(\d+)/)
      lineNo = m ? Number(m[1]) : 0
      continue
    }
    if (path && raw.startsWith("+") && !raw.startsWith("+++")) {
      out.push({ path, line: lineNo, text: raw.slice(1) })
      lineNo++
    }
  }
  return out
}

function git(args) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, windowsHide: true })
  if (r.status !== 0) {
    process.stderr.write(`secret-scan: git ${args.join(" ")} failed: ${r.stderr}\n`)
    process.exit(2)
  }
  return r.stdout
}

export function scanDiff(diff, names) {
  const findings = []
  for (const name of names) {
    if (forbiddenName(name)) findings.push({ path: name, line: 0, kind: "forbidden-file" })
  }
  for (const { path, line, text } of addedLines(diff)) {
    for (const kind of scanLine(text)) findings.push({ path, line, kind })
  }
  return findings
}

function main(argv) {
  const mode = argv[0] || "--staged"
  let findings
  if (mode === "--staged") {
    const diff = git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--text", "--diff-filter=ACMR"])
    const names = git(["diff", "--cached", "--name-only", "--diff-filter=ACR"]).split("\n").filter(Boolean)
    findings = scanDiff(diff, names)
  } else if (mode === "--range") {
    const range = argv[1]
    if (!range) {
      process.stderr.write("secret-scan: --range needs A..B\n")
      return 2
    }
    const diff = git(["log", "-p", "-U0", "--no-color", "--no-ext-diff", "--text", "--format=", "--diff-filter=ACMR", range])
    const names = git(["log", "--name-only", "--format=", "--diff-filter=ACR", range]).split("\n").filter(Boolean)
    findings = scanDiff(diff, [...new Set(names)])
  } else if (mode === "--files") {
    findings = []
    for (const path of argv.slice(1)) {
      if (forbiddenName(path)) findings.push({ path, line: 0, kind: "forbidden-file" })
      const lines = readFileSync(path, "utf8").split("\n")
      lines.forEach((text, i) => scanLine(text).forEach((kind) => findings.push({ path, line: i + 1, kind })))
    }
  } else {
    process.stderr.write(`secret-scan: unknown mode ${mode}\n`)
    return 2
  }
  if (findings.length === 0) return 0
  process.stderr.write("\nCommit stopped: it looks like a key or password is about to be committed.\n\n")
  for (const f of findings) process.stderr.write(`  ${f.path}${f.line ? `:${f.line}` : ""}  (${f.kind})\n`)
  process.stderr.write(
    "\nRemove the value (use an environment variable or the app's secret store) and commit again.\n" +
      `If it is a deliberate fake in a test, build it at run time or add "${ALLOW_MARKER}" on that line.\n\n`,
  )
  return 1
}

let isMain = false
try {
  isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
} catch {
  isMain = false
}
if (isMain) process.exit(main(process.argv.slice(2)))
