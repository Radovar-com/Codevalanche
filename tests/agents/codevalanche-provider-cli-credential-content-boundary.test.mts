/**
 * PROVIDER CLI CREDENTIALS ARE THE CLI'S, NOT OURS (APP-15, 19 Oct 2026).
 *
 * Provider terms forbid a third-party app from reading a CLI's OAuth token and
 * calling the provider's services with it. Codevalanche used to read
 * `claudeAiOauth.accessToken` from Claude Code's `.credentials.json` and call
 * `https://api.anthropic.com/api/oauth/usage` itself to show percentages.
 * APP-15 removed that probe, an owner exception restored it on 20 Oct, and
 * Astra 85 removed it again in df6d37b3e. No exception remains: the official
 * CLI stream supplies the usage windows (astra-85-official-provider-boundary).
 *
 * This scan keeps every source away from it, over every product source
 * (TS/JS, the Tauri shell, the bridge and the native Rust crates; tests and
 * fixtures excluded):
 *
 *   1. No product source names Claude Code's token container (`claudeAiOauth`),
 *      calls Anthropic's OAuth API, sends the OAuth beta header, or calls the
 *      private services behind the Codex and Gemini CLIs.
 *   2. No product source reads the Claude credential file's bytes: a file that
 *      resolves the Claude credentials path may stat it (presence, rotation)
 *      but never hands it to a read.
 *   3. Every product source that names an OAuth token field
 *      (`access_token` / `refresh_token` / `id_token`) is in the ledger below
 *      with the reason it may. A new one fails until it is reviewed; an entry
 *      that no longer matches fails until it is removed, so the ledger only
 *      shrinks. The `cli-credential` entries read a CLI's sign-in file locally
 *      and never send it anywhere; APP-16 is to replace them with non-secret
 *      identity.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { tokenuriRust } from "../../scripts/disciplina/scrieri-directe.mjs"
import { delimitatoriRust } from "../../scripts/disciplina/structura-rust.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const PRODUCT_ROOTS = [
  "lib", "app", "components", "hooks",
  "desktop/src-tauri/src", "desktop/src-tauri/crates", "desktop/bridge", "desktop/native",
]
const RETAINED_CLAUDE_ROOT = "compat/motor-node/retained-claude/lib"
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".rs"])
const SKIPPED_DIRECTORIES = new Set(["node_modules", "target", ".next", "__tests__", "tests", "fixtures", "__fixtures__"])

function isTestFile(relative: string): boolean {
  const base = path.posix.basename(relative)
  return /\.(test|spec)\.[cm]?[jt]sx?$/u.test(base)
    || /(^|_)tests?\.rs$/u.test(base)
    || relative.split("/").some((segment) => /_tests$/u.test(segment))
}

function withoutInlineRustTestModules(text: string): string {
  const tokens = tokenuriRust(text)
  const code = tokens.map((token: { text: string }) => token.text)
  const { sfarsituri } = delimitatoriRust(code)
  const parts: string[] = []
  let keptFrom = 0
  for (let index = 0; index < code.length; index += 1) {
    if (code.slice(index, index + 8).join('') !== '#[cfg(test)]mod') continue
    if (!/^\w+$/u.test(code[index + 8] ?? '') || code[index + 9] !== '{') continue
    const end = sfarsituri.get(index + 9)
    if (end === undefined) continue
    parts.push(text.slice(keptFrom, tokens[index].inceput), '\n')
    keptFrom = tokens[end].inceput + tokens[end].text.length
    index = end
  }
  parts.push(text.slice(keptFrom))
  return parts.join('')
}

function sourcesIn(roots: readonly string[]): Map<string, string> {
  const sources = new Map<string, string>()
  const visit = (absolute: string) => {
    let stat
    try { stat = statSync(absolute) } catch { return }
    if (stat.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(path.basename(absolute))) return
      for (const entry of readdirSync(absolute)) visit(path.join(absolute, entry))
      return
    }
    const relative = path.relative(REPO_ROOT, absolute).split(path.sep).join("/")
    if (!SOURCE_EXTENSIONS.has(path.extname(absolute)) || isTestFile(relative)) return
    const text = readFileSync(absolute, "utf8")
    sources.set(relative, relative.endsWith(".rs") ? withoutInlineRustTestModules(text) : text)
  }
  for (const root of roots) visit(path.join(REPO_ROOT, root))
  return sources
}

const PRODUCT_SOURCES = sourcesIn(PRODUCT_ROOTS)
const RETAINED_CLAUDE_SOURCES = sourcesIn([RETAINED_CLAUDE_ROOT])
const SOURCES = new Map([...PRODUCT_SOURCES, ...RETAINED_CLAUDE_SOURCES])

// The Claude usage probe was retired with the Node routes; the detectors are proven on a synthetic file of its name.
const CLAUDE_USAGE_PROBE = "lib/desktop/limits/codevalancheDesktopClaudeRateLimitsProbe.ts"

const FORBIDDEN: ReadonlyArray<{ readonly pattern: RegExp; readonly why: string }> = [
  { pattern: /claudeAiOauth/u, why: "Claude Code's OAuth token container" },
  { pattern: /api\.anthropic\.com\/api\/oauth/u, why: "Anthropic's OAuth API (needs the CLI's token)" },
  { pattern: /\/api\/oauth\/usage/u, why: "Claude's account usage endpoint" },
  { pattern: /oauth-20\d\d-\d\d-\d\d/u, why: "the Anthropic OAuth beta header" },
  { pattern: /chatgpt\.com\/backend-api/u, why: "the private service behind the Codex CLI" },
  { pattern: /cloudcode-pa\.googleapis\.com/u, why: "the private service behind the Gemini CLI" },
]

/** Product sources allowed to name an OAuth token field, and why. */
const TOKEN_FIELD_LEDGER: Readonly<Record<string, string>> = {
  "lib/agent/codevalancheAgentMcpContracts.ts": "redaction: names token fields only to strip them",
  "lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts": "redaction: names token fields only to strip them",
  "lib/observability/logger.ts": "redaction: names token fields only to strip them",
  "desktop/src-tauri/src/logging_privacy.rs": "redaction: names token fields only to strip them",
  "lib/codevalanche/accounts/accountIdentityService.ts": "own account: Codevalanche's own sign-in",
  "desktop/src-tauri/src/commands/authorities/account_auth_backend.rs": "own account: Codevalanche's own sign-in",
  "lib/desktop/codevalancheDesktopConnectorOAuth.ts": "MCP connector OAuth the user grants Codevalanche itself",
  "lib/desktop/codevalancheDesktopConnectorService.ts": "MCP connector OAuth the user grants Codevalanche itself",
  "lib/desktop/codevalancheDesktopCodexCliSanitizedAuth.ts":
    "cli-credential (APP-16): validates Codex auth.json locally and writes an isolated copy for the official CLI; never sent",
  "lib/desktop/codevalancheDesktopCodexCliSubscriptionRefresh.ts":
    "cli-credential (APP-16): checks Codex auth.json can be renewed by the official CLI; never sent",
  // Reviewed 2026-11-07: the Rust owners that took these jobs over from Node
  // (FN-2 accounts, FN-7 auth, L9 routes). Each was read for where the token
  // goes; none calls a network API with a CLI's token.
  "desktop/native/rust/codevalanche-ai-connections/src/accounts/mod.rs":
    "redaction: `redact` names token fields only to replace the whole diagnostic with [REDACTED]",
  "desktop/native/rust/codevalanche-ai-connections/src/models/inventory.rs":
    "redaction: `sanitize` names token fields only to drop those keys from inventory rows",
  "desktop/native/rust/codevalanche-ai-connections/src/text_models/zai.rs":
    "redaction: names `access_token` only to blank its value in URL query strings",
  "desktop/src-tauri/src/commands/authorities/account_auth_native_client.rs":
    "own account: Codevalanche's own OIDC sign-in, relayed to its sidecar broker",
  "desktop/src-tauri/src/fn7_host/auth/admission.rs": "own account: Codevalanche's own sign-in (ID token admission)",
  // Reviewed 2026-12-18 (1.1.85.4 integration): the Rust phone bridge's push sender. The
  // field is the optional Expo push-service access token Codevalanche itself holds
  // (every caller passes None today); it never reads or sends a CLI's credential.
  "desktop/native/rust/codevalanche-phone-bridge/src/push.rs":
    "own service: optional Expo push access token for the phone notifications; never a CLI's token",
  "desktop/src-tauri/src/fn7_host/auth/custody.rs": "own account: Codevalanche's own sign-in (token custody and revocation)",
  "desktop/src-tauri/src/fn7_host/auth/id_token.rs": "own account: Codevalanche's own sign-in (ID token claims)",
  "desktop/src-tauri/src/fn7_host/auth/mod.rs": "own account: Codevalanche's own sign-in (module list and docs)",
  "desktop/src-tauri/src/fn7_host/auth/web_flow.rs": "own account: Codevalanche's own sign-in (web code exchange)",
  "desktop/native/rust/codevalanche-ai-connections/src/services/oauth.rs":
    "MCP connector OAuth the user grants Codevalanche itself",
  // Reviewed 2026-12-25 (1.1.91): the connector refresh, moved out of oauth.rs. It reads only the connector's own
  // record and sends the refresh token only to that record's token endpoint, after `endpoint_allowed` accepts it.
  "desktop/native/rust/codevalanche-ai-connections/src/services/oauth/token_access.rs":
    "MCP connector OAuth the user grants Codevalanche itself",
  "desktop/native/rust/codevalanche-agent-runtime/src/fn2_adapter.rs":
    "MCP connector OAuth the user grants Codevalanche itself (hands a connector's own token to its tool)",
  "desktop/native/rust/codevalanche-ai-connections/src/accounts/metadata_home.rs":
    "cli-credential (APP-16): writes the isolated Codex auth.json copy for the official CLI with the refresh token disabled; never sent",
  "desktop/native/rust/codevalanche-ai-connections/src/accounts/profiles.rs":
    "cli-credential (APP-16): decodes Codex auth.json claims locally for account, plan and expiry; never sent",
  "desktop/native/rust/codevalanche-ai-connections/src/qualification/official_auth.rs":
    "cli-credential (APP-16): checks only that the Gemini or Kimi CLI sign-in file holds a token (a boolean); never sent",
  "desktop/src-tauri/src/native_composition/agents_owners_gemini.rs":
    "cli-credential (APP-16): hashes the Gemini CLI sign-in into a local SHA-256 account scope; never sent",
}

const TOKEN_FIELD = /\b(access_token|refresh_token|id_token)\b/u
const REVIEWED_CITATION_FILE = "lib/desktop/codevalancheDesktopConnectorCatalog.ts"
// Reviewed immutable PR130 bytes: a later catalog edit requires a new review,
// even if it tries to reuse a citation as an indirectly computed token key.
const REVIEWED_CITATION_FILE_SHA256 = "028e5188a741e976d8855d30248a3f34447c2a6adc5eec77eb92195a60f6f7bc"
const REVIEWED_CITATIONS: Readonly<Record<string, number>> = {
  // Notion and Cloudflare discovery citations, respectively. Each is one
  // literal occurrence, not a permission for the file or any evidence array.
  "6b6915503f2e091a4129871b943c5f0dee3b123d62018d05e1e8e67c3a117e29": 1,
  "d661c6e8df134121833c147c10e14c5eccbf3ad1f229b32fa1a85fd7ec78ea1f": 1,
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

function namesOAuthTokenField(text: string, file = "scan.ts"): boolean {
  // Ignore only the reviewed rejection predicate. Any other occurrence still fails.
  if (file === "app/studio/_components/useConnectedServiceConversation.ts") text = text.replace("/\\bBearer\\s+\\S|\\b(?:access_token|token|password|secret|api[_-]?key)\\s*[:=]\\s*\\S/iu.test(text)", "")
  if (!TOKEN_FIELD.test(text)) return false
  if (file !== REVIEWED_CITATION_FILE || sha256(text) !== REVIEWED_CITATION_FILE_SHA256) return true
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const citations: Array<{ start: number; end: number }> = []
  const used: Record<string, number> = {}
  const visit = (node: ts.Node): void => {
    // The exact reviewed literals alone are prose. Expressions, templates,
    // other strings/files, changed context, and extra occurrences stay scanned.
    if (ts.isStringLiteral(node) && /^https:\/\/\S+/u.test(node.text)
      && ts.isArrayLiteralExpression(node.parent)
      && ts.isPropertyAssignment(node.parent.parent)
      && node.parent.parent.initializer === node.parent
      && (ts.isIdentifier(node.parent.parent.name) || ts.isStringLiteral(node.parent.parent.name))
      && node.parent.parent.name.text === "evidence") {
      const digest = sha256(node.text)
      if (digest in REVIEWED_CITATIONS) {
        used[digest] = (used[digest] ?? 0) + 1
        if (used[digest]! <= REVIEWED_CITATIONS[digest]!) citations.push({ start: node.getStart(source), end: node.end })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.deepEqual(used, REVIEWED_CITATIONS, "reviewed discovery citations must retain their exact occurrence budgets")
  let executableText = text
  for (const { start, end } of citations.reverse()) {
    executableText = executableText.slice(0, start) + " ".repeat(end - start) + executableText.slice(end)
  }
  return TOKEN_FIELD.test(executableText)
}

test("connected service redaction can never hide another token field read", () => {
  const file = "app/studio/_components/useConnectedServiceConversation.ts"
  const source = SOURCES.get(file)!
  const guard = "/\\bBearer\\s+\\S|\\b(?:access_token|token|password|secret|api[_-]?key)\\s*[:=]\\s*\\S/iu.test(text)"
  assert.ok(source.includes(guard))
  assert.equal(namesOAuthTokenField(source, file), false)
  assert.equal(namesOAuthTokenField(source + '\nconst key = row.access_token', file), true)
})
test("documentary evidence cannot conceal an OAuth token field read", () => {
  const evidence = 'const row = { evidence: ["https://provider.test/discovery: public client, refresh_token, revocation_endpoint"] }'
  const catalog = SOURCES.get(REVIEWED_CITATION_FILE)!
  assert.equal(sha256(catalog), REVIEWED_CITATION_FILE_SHA256, "reviewed catalog context must stay immutable")
  assert.equal(namesOAuthTokenField(catalog, REVIEWED_CITATION_FILE), false, "only the two reviewed citations have a budget")
  assert.equal(namesOAuthTokenField(catalog, "unreviewed.ts"), true, "copying reviewed text to a new file is not reviewed")
  assert.equal(namesOAuthTokenField(evidence, REVIEWED_CITATION_FILE), true, "an arbitrary citation has no budget even in the reviewed file")
  const indirectRead = 'const row={evidence:["https://provider.test/refresh_token"]}; const token=credential[row.evidence[0].split("/").pop()]'
  assert.equal(namesOAuthTokenField(indirectRead), true, "unreviewed evidence must not supply an indirect credential key")
  for (const mutation of [
    `${catalog}\n${indirectRead}`,
    `${catalog}\nconst token = credential[qualification.notion.evidence[0].split(", ").at(-2)]`,
    `${catalog}\nconst extra = { evidence: ["https://mcp.notion.com/.well-known/oauth-authorization-server: registration_endpoint, S256, public client authentication, refresh_token, revocation_endpoint"] }`,
    catalog.replace("public client authentication, refresh_token", "changed citation, refresh_token"),
  ]) assert.equal(namesOAuthTokenField(mutation, REVIEWED_CITATION_FILE), true, "changed or extra evidence must be reviewed")
  for (const mutation of [
    `${evidence}; const token = credential.refresh_token`,
    `${evidence}; const token = credential["access_token"]`,
    'const row = { evidence: [credential.id_token] }',
    'const row = { evidence: [`https://provider.test/${credential.refresh_token}`] }',
    'const row = { evidence: ["https://provider.test/refresh_token"], refresh_token: readSecret() }',
    'const tokenField = "refresh_token"',
  ]) assert.equal(namesOAuthTokenField(mutation), true, `credential access must still be reviewed: ${mutation}`)
})

function runtimeImportCapabilities(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true)
  const capabilities: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) && (!node.importClause || !node.importClause.isTypeOnly))
      || (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly)
      || (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
      || (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require")
        || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "require")))) {
      capabilities.push(node.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return capabilities
}

test("the retired parser cannot acquire I/O through dynamic, CommonJS, or side-effect imports", () => {
  assert.deepEqual(runtimeImportCapabilities('import type { Usage } from "./usage.ts"'), [])
  for (const executable of [
    'import "fs"',
    'import { readFile } from "fs"',
    'await import("fs")',
    'const fs = require("fs")',
    'import fs = require("fs")',
    'export { readFile } from "fs"',
    'module.require("fs")',
    'async function read() { const { readFile } = await import("fs"); readFile(path, callback) }',
  ]) assert.ok(runtimeImportCapabilities(executable).length > 0, `the no-I/O parser must reject: ${executable}`)
})

test("the credential scan excludes only actual inline Rust test modules", () => {
  const testFixture = '#[cfg(test)] mod tests { const FIXTURE: &str = "refresh_token"; }'
  assert.equal(namesOAuthTokenField(withoutInlineRustTestModules(testFixture)), false)
  const productRead = 'fn live() { let field = "access_token"; }'
  assert.equal(namesOAuthTokenField(withoutInlineRustTestModules(`${testFixture}\n${productRead}`)), true)
  const sharedCode = testFixture.replace('cfg(test)', 'cfg(any(test, windows))')
  assert.equal(namesOAuthTokenField(withoutInlineRustTestModules(sharedCode)), true)
  const stringWithTestSyntax = `const SNIPPET: &str = r#"${testFixture}"#;`
  assert.equal(namesOAuthTokenField(withoutInlineRustTestModules(stringWithTestSyntax)), true)
})

test("the product scan reaches the product (control)", () => {
  assert.ok(PRODUCT_SOURCES.size > 500, `only ${PRODUCT_SOURCES.size} product sources were found`)
  assert.ok(PRODUCT_SOURCES.has("lib/desktop/codevalancheDesktopConnectorCatalog.ts"), "connector catalog leaf is scanned")
})

test("the credential scan reaches both relocated Claude Auth modules (control)", () => {
  for (const module of ["codevalancheDesktopClaudeCliAuth.ts", "codevalancheDesktopClaudeCliAuthVerification.ts"]) {
    const file = `${RETAINED_CLAUDE_ROOT}/desktop/${module}`
    assert.ok(RETAINED_CLAUDE_SOURCES.has(file) && SOURCES.has(file), `${module} is scanned in the retained tree`)
  }
})

function forbiddenProviderSources(sources: ReadonlyMap<string, string>): string[] {
  const hits: string[] = []
  for (const [file, text] of sources) {
    for (const { pattern, why } of FORBIDDEN) {
      if (!pattern.test(text)) continue
      hits.push(`${file}: ${why} (${pattern})`)
    }
  }
  return hits
}

test("no product source reads Claude Code's OAuth token or calls a provider service behind a CLI", () => {
  assert.deepEqual(forbiddenProviderSources(SOURCES), [], "Astra 85 leaves no Claude OAuth exception")
})

function claudeCredentialReaders(sources: ReadonlyMap<string, string>): string[] {
  const hits: string[] = []
  const read = /\b(readFile|readFileSync|createReadStream|openSync|open)\s*\([^)]*([cC]redentials?Path|\.credentials\.json)/u
  for (const [file, text] of sources) {
    if (!/ClaudeCredentialsPath|\.credentials\.json/u.test(text)) continue
    if (read.test(text)) hits.push(file)
  }
  return hits
}

test("the Claude credential file is stat-ed for presence and rotation, never read", () => {
  assert.deepEqual(claudeCredentialReaders(SOURCES), [], "Astra 85 permits no Claude credential byte reader")
})

test("the retired probe cannot regain a credential-read exception through a source mutation", () => {
  const restored = `const token = JSON.parse(readFileSync(resolveClaudeCredentialsPath(), "utf8")).claudeAiOauth.accessToken`
  const mutated = new Map([[CLAUDE_USAGE_PROBE, restored]])
  assert.ok(forbiddenProviderSources(mutated).some((hit) => hit.includes("OAuth token container")))
  assert.deepEqual(claudeCredentialReaders(mutated), [CLAUDE_USAGE_PROBE])
})

test("every product source naming an OAuth token field is in the reviewed ledger, and the ledger only shrinks", () => {
  const found = [...SOURCES].filter(([file, text]) => namesOAuthTokenField(text, file)).map(([file]) => file).sort()
  const unreviewed = found.filter((file) => !(file in TOKEN_FIELD_LEDGER))
  assert.deepEqual(unreviewed, [], "a new product source names an OAuth token field: review it and add it with its reason")
  const stale = Object.keys(TOKEN_FIELD_LEDGER).filter((file) => !found.includes(file)).sort()
  assert.deepEqual(stale, [], "a ledger entry no longer names a token field: remove it")
})
