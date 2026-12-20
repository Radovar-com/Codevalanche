/**
 * Audit A1 (lot F · F3, 25 Sep 2026): every secret the Rust shell injects into
 * the sidecar stays out of every official child's environment.
 *
 * WHAT WAS MISSED. `build_sidecar_environment` (`desktop/src-tauri/src/sidecar.rs`)
 * mints `AI_USAGE_DIGEST_SECRET` for the sidecar at every launch, and it was not
 * in `CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST`: every harness child (Codex,
 * Claude, Gemini, the BYOK routes) inherited it. The existing tests built their
 * sentinel lists FROM that denylist, so a secret missing from the denylist was
 * missing from the tests too.
 *
 * WHAT THIS PINS. The list comes from the Rust source, not from the denylist:
 * every `env.insert(…)` in `build_sidecar_environment` is read, a key whose
 * value is a secret, a token or `random_secret_hex()` (or whose name says
 * SECRET/TOKEN) is a secret, and every other key must be on the reviewed public
 * list below. A newly injected key therefore either fails as unclassified or is
 * treated as a secret and must be kept out of every child. Values are synthetic
 * sentinels; no real key is used.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import * as SafeExecutionEnv from "../lib/desktop/codevalancheDesktopSafeExecutionEnv.ts"
import { buildCodevalancheCodexApiKeyChildEnv } from "../lib/desktop/codexCliApiKeyHome.ts"
import { buildCodevalancheDesktopNativeChildEnv } from "../lib/desktop/codevalancheDesktopNativeChildEnv.ts"
import { createSafeCodevalancheDesktopDeepseekHarnessChildEnv } from "../lib/desktop/deepseekHarnessExternalAgentProvider.ts"
import { buildCodevalancheZCodeSubscriptionSafeEnv } from "../lib/ai/providers/zcodeSubscriptionContract.ts"

const REPO_ROOT = process.cwd()

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8").replace(/\r\n/g, "\n")
}

/**
 * The keys `build_sidecar_environment` sets that are NOT secrets, each
 * reviewed: fixed strings, paths inside the profile, the build's identity and
 * its public signer pins.
 */
const REVIEWED_PUBLIC_SIDECAR_KEYS = new Set([
  "PORT",
  "HOSTNAME",
  "NODE_ENV",
  // Runtime overlay provenance is consumed before harness spawn; it contains
  // only the original non-secret runtime values and added variable names.
  "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA",
  "NoDefaultCurrentDirectoryInExePath",
  "CODEVALANCHE_IDENTITY_ADAPTER",
  "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
  "CODEVALANCHE_AUDIT_LOCAL_CHAIN",
  "CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT",
  "CODEVALANCHE_AGENT_EVENT_LOG_ROOT",
  "CODEVALANCHE_PREVIEW_INSPECTOR",
  // Public SHA-256 pins of the release signer, compiled into the shell.
  "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256",
  "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256",
  "CODEVALANCHE_WORKSPACE_ROOT",
  "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
  "CODEVALANCHE_DESKTOP_APP_NAME",
  "CODEVALANCHE_DESKTOP_CURRENT_VERSION",
  "CODEVALANCHE_DESKTOP_RELEASE_CHANNEL",
  "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
  "CODEVALANCHE_DESKTOP_PLATFORM",
  "CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY",
])

/** The secrets the shell injects today; the parser must find at least these. */
const KNOWN_INJECTED_SECRETS = [
  "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN",
  "CODEVALANCHE_DESKTOP_ADMISSION_SECRET",
  "CODEVALANCHE_SESSION_SECRET",
  "AI_USAGE_DIGEST_SECRET",
]

type SidecarInsert = { readonly key: string; readonly value: string; readonly secret: boolean }

function buildSidecarEnvironmentBody(): string {
  const source = read("desktop/src-tauri/src/sidecar.rs")
  const start = source.indexOf("pub fn build_sidecar_environment(")
  assert.ok(start >= 0, "sidecar.rs no longer declares build_sidecar_environment")
  const end = source.indexOf("\n}\n", start)
  assert.ok(end > start, "build_sidecar_environment has no closing brace at column 0")
  return source.slice(start, end)
}

/** `pub const NAME: &str = "VALUE";` in update_publisher.rs. */
function publisherConstant(name: string): string {
  const source = read("desktop/src-tauri/src/update_publisher.rs")
  const match = new RegExp(`pub const ${name}: &str = "([A-Z0-9_]+)";`, "u").exec(source)
  assert.ok(match, `update_publisher.rs no longer declares ${name}`)
  return match[1]
}

/** The text between `(` at `open` and its matching `)`. */
function balanced(text: string, open: number): string {
  let depth = 0
  let inString = false
  for (let index = open; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (character === "\\") index += 1
      else if (character === "\"") inString = false
      continue
    }
    if (character === "\"") inString = true
    else if (character === "(") depth += 1
    else if (character === ")") {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, index)
    }
  }
  throw new Error("unbalanced env.insert(…) in build_sidecar_environment")
}

/** Split `key, value` at the first comma outside any bracket or string. */
function splitArguments(inner: string): [string, string] {
  let depth = 0
  let inString = false
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index]
    if (inString) {
      if (character === "\\") index += 1
      else if (character === "\"") inString = false
      continue
    }
    if (character === "\"") inString = true
    else if ("([{".includes(character)) depth += 1
    else if (")]}".includes(character)) depth -= 1
    else if (character === "," && depth === 0) {
      return [inner.slice(0, index).trim(), inner.slice(index + 1).trim().replace(/,$/u, "").trim()]
    }
  }
  throw new Error(`env.insert(${inner}) has no value`)
}

const SECRET_VALUE = /secret|token|random_secret_hex|password|private_key|cookie/iu
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|COOKIE)(_|$)/u

function readSidecarInserts(): SidecarInsert[] {
  const body = buildSidecarEnvironmentBody()
  const inserts: SidecarInsert[] = []
  let cursor = body.indexOf("env.insert(")
  while (cursor >= 0) {
    const [keyExpression, valueExpression] = splitArguments(balanced(body, cursor + "env.insert".length))
    let key: string
    const literal = /^"([A-Za-z0-9_]+)"\.into\(\)$/u.exec(keyExpression)
    const constant = /^crate::update_publisher::([A-Z_]+)\.into\(\)$/u.exec(keyExpression)
    if (literal) key = literal[1]
    else if (constant) key = publisherConstant(constant[1])
    else throw new Error(`the parity test cannot read this key: env.insert(${keyExpression}, …) — name it with a literal`)
    // A string literal is compiled into the shell and is the same for every
    // launch: never a secret. Judge what is left.
    const computed = valueExpression.replace(/"(?:[^"\\]|\\.)*"/gu, "\"\"")
    inserts.push({ key, value: valueExpression, secret: SECRET_VALUE.test(computed) || SECRET_NAME.test(key) })
    cursor = body.indexOf("env.insert(", cursor + 1)
  }
  return inserts
}

const INSERTS = readSidecarInserts()
const INJECTED_SECRETS = [...new Set(INSERTS.filter((insert) => insert.secret).map((insert) => insert.key))].sort()

// Lot G — G3 (SEC-04): the names the PRODUCT reads, not only those the shell
// injects. `CODEVALANCHE_DATABASE_URL`, `…_ACCOUNTS_ADMIN_TOKEN`,
// `…_ACCOUNTS_SERVICE_CLIENT_SECRET`, `…_ENTITLEMENTS_API_TOKEN` and
// `…_DESKTOP_UPDATE_FEED_AUTHORIZATION` are read by the product but no shell
// injects them, so the list above never saw them and every child inherited
// them whenever they were set (dev, or injected). The product's own source is
// scanned: a name read through an `env` accessor or written as a quoted
// literal, whose words say it is a credential, must be kept out of children
// or be reviewed below with the reason it is not a child's secret.
const PRODUCT_SOURCE_ROOTS = ["lib", "app", "components", "desktop/bridge"]
const PRODUCT_ENV_NAME = /(?:\benv\??(?:\.|\[\s*["'])|["'])((?:CODEVALANCHE|CREATOR|AI_USAGE)_[A-Z0-9_]+)\b/gu
const CREDENTIAL_WORDS = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|SIGNING_KEY|API_KEY|AUDIT_KEY|COOKIE|AUTHORIZATION|CREDENTIALS?|DATABASE_URL|PAT|DSN|PASSPHRASE)(_|$)/u

/** Credential-looking names the product reads that are, each for its stated reason, not a secret a child must lose. */
const REVIEWED_PRODUCT_NAMES_NOT_CHILD_SECRETS = new Map([
  ["CODEVALANCHE_AI_WORKSPACE_TOKEN_BUDGET", "a number of model tokens, not a credential"],
  ["CODEVALANCHE_PERMISSION_TOKEN", "minted per run and handed to the permission MCP server in its mcp.json; the sidecar's own environment never holds it"],
  ["CODEVALANCHE_MCP_SECRET_", "a prefix: the names minted under it carry the MCP secrets Codex is handed by design"],
])

function productSourceFiles(): string[] {
  const files: string[] = []
  const walk = (relative: string) => {
    const absolute = path.join(REPO_ROOT, relative)
    const stats = fs.statSync(absolute)
    if (stats.isFile()) {
      // lib/config/environmentKeys.ts (FN, generated by build:configuration) only lists every
      // environment name the repository mentions, test fixtures included; it reads none of them.
      if (relative.split(path.sep).join("/") === "lib/config/environmentKeys.ts") return
      if (/\.(?:ts|tsx|mts|mjs|cjs|js)$/u.test(relative) && !/\.test\./u.test(relative)) files.push(relative)
      return
    }
    for (const entry of fs.readdirSync(absolute)) {
      if (entry === "node_modules" || entry === "__tests__" || entry === "tests") continue
      walk(path.join(relative, entry))
    }
  }
  for (const root of PRODUCT_SOURCE_ROOTS) walk(root)
  return files
}

/** name → the product files that read it. */
function readProductCredentialNames(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of productSourceFiles()) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8")
    for (const match of text.matchAll(PRODUCT_ENV_NAME)) {
      const name = match[1]
      if (!CREDENTIAL_WORDS.test(name)) continue
      const readers = found.get(name) ?? []
      if (!readers.includes(file)) readers.push(file)
      found.set(name, readers)
    }
  }
  return found
}

const PRODUCT_CREDENTIAL_NAMES = readProductCredentialNames()
const PRODUCT_CHILD_SECRETS = [...PRODUCT_CREDENTIAL_NAMES.keys()]
  .filter((name) => !REVIEWED_PRODUCT_NAMES_NOT_CHILD_SECRETS.has(name))
  .sort()

function mixedCase(name: string): string {
  return [...name].map((letter, index) => (index % 2 ? letter.toLowerCase() : letter.toUpperCase())).join("")
}

/** A sidecar environment as the shell hands it over: secrets as sentinels, plus ordinary OS values. */
function sidecarEnvironment(names: readonly string[] = INJECTED_SECRETS): { readonly env: Record<string, string>; readonly sentinels: readonly string[] } {
  const env: Record<string, string> = {
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Users\\owner\\AppData\\Local\\Temp",
    HOME: "C:\\Users\\owner",
    USERPROFILE: "C:\\Users\\owner",
    APPDATA: "C:\\Users\\owner\\AppData\\Roaming",
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "C:\\Users\\owner\\AppData\\Roaming\\creator-desktop",
  }
  const sentinels: string[] = []
  for (const name of names) {
    for (const spelling of new Set([name, name.toLowerCase(), mixedCase(name)])) {
      const sentinel = `synthetic-injected-secret-${spelling}-sentinel`
      env[spelling] = sentinel
      sentinels.push(sentinel)
    }
  }
  return { env, sentinels }
}

/** Every official child builder, each fed the whole sidecar environment the way its call site does. */
function officialChildren(env: Record<string, string>): ReadonlyArray<readonly [string, Record<string, string>]> {
  const exported = Object.entries(SafeExecutionEnv).filter(
    ([name, value]) => /^createSafeCodevalancheDesktop\w*Env$/u.test(name) && typeof value === "function",
  ) as Array<[string, (source: Record<string, string | undefined>) => Record<string, string | undefined>]>
  assert.ok(exported.length >= 9, `expected the nine safe builders, found ${exported.map(([name]) => name).join(", ")}`)
  const children: Array<readonly [string, Record<string, string>]> = exported.map(([name, build]) => [
    name,
    Object.fromEntries(Object.entries(build(env)).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
  ] as const)
  children.push(["buildCodevalancheCodexApiKeyChildEnv", buildCodevalancheCodexApiKeyChildEnv(env, "C:\\isolated-codex-home")])
  children.push(["buildCodevalancheZCodeSubscriptionSafeEnv", buildCodevalancheZCodeSubscriptionSafeEnv(env)])
  children.push(["buildCodevalancheDesktopNativeChildEnv", buildCodevalancheDesktopNativeChildEnv(env, env, "win32")])
  children.push([
    "createSafeCodevalancheDesktopDeepseekHarnessChildEnv",
    createSafeCodevalancheDesktopDeepseekHarnessChildEnv({
      env,
      workspaceRoot: "C:\\workspace",
      sessionsRoot: "C:\\sessions",
      engineBaseUrl: "http://127.0.0.1:11540/v1",
      engineToken: "per-run-engine-token-by-design",
      engineModelTag: "model",
      permissionMode: "ask",
    }),
  ])
  return children
}

test("the shell's sidecar environment is read from sidecar.rs, and every key is classified", () => {
  const keys = INSERTS.map((insert) => insert.key)
  assert.ok(keys.length >= 20, `only ${keys.length} inserts read from build_sidecar_environment`)
  for (const known of KNOWN_INJECTED_SECRETS) {
    assert.ok(INJECTED_SECRETS.includes(known), `${known} is injected by the shell but not recognised as a secret`)
  }
  for (const insert of INSERTS) {
    if (insert.secret) {
      assert.ok(!REVIEWED_PUBLIC_SIDECAR_KEYS.has(insert.key), `${insert.key} is on the public list but its value is a secret: ${insert.value}`)
      continue
    }
    assert.ok(
      REVIEWED_PUBLIC_SIDECAR_KEYS.has(insert.key),
      `sidecar.rs injects ${insert.key} (${insert.value}); decide whether it is a secret, and keep it out of children or add it to the public list`,
    )
  }
  for (const reviewed of REVIEWED_PUBLIC_SIDECAR_KEYS) {
    assert.ok(keys.includes(reviewed), `${reviewed} is on the public list but sidecar.rs no longer injects it`)
  }
})

test("no secret the shell injects reaches any official child, in any spelling", () => {
  const { env, sentinels } = sidecarEnvironment()
  const secretNames = new Set(INJECTED_SECRETS.map((name) => name.toUpperCase()))
  for (const [builder, child] of officialChildren(env)) {
    for (const [key, value] of Object.entries(child)) {
      assert.ok(!secretNames.has(key.toUpperCase()), `${builder} passes ${key} to its child`)
      for (const sentinel of sentinels) {
        assert.ok(!value.includes(sentinel), `${builder} passes an injected secret to its child under ${key}`)
      }
    }
    // Still an environment a child can run in.
    assert.ok(Object.keys(child).some((key) => key.toUpperCase() === "SYSTEMROOT" || key.toUpperCase() === "PATH"), builder)
  }
})

test("the denylist names every secret the shell injects", () => {
  const denied = new Set(SafeExecutionEnv.CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST.map((name) => name.toUpperCase()))
  for (const secret of INJECTED_SECRETS) {
    assert.ok(denied.has(secret.toUpperCase()), `${secret} is injected by sidecar.rs but missing from the child denylist`)
  }
})

// Lot G — G3 (SEC-04)
test("every credential the product reads is kept out of children, or reviewed as not a child's secret", () => {
  // The scanner still sees what it must: if these disappear, it went blind.
  for (const known of ["CODEVALANCHE_SESSION_SECRET", "CODEVALANCHE_DATABASE_URL", "CODEVALANCHE_ENTITLEMENTS_API_TOKEN", "CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION"]) {
    assert.ok(PRODUCT_CREDENTIAL_NAMES.has(known), `the product scan no longer finds ${known}`)
  }
  for (const [reviewed, reason] of REVIEWED_PRODUCT_NAMES_NOT_CHILD_SECRETS) {
    assert.ok(PRODUCT_CREDENTIAL_NAMES.has(reviewed), `${reviewed} is reviewed (${reason}) but the product no longer reads it`)
  }
  const denied = new Set(SafeExecutionEnv.CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST.map((name) => name.toUpperCase()))
  const inherited = PRODUCT_CHILD_SECRETS.filter(
    (name) => !denied.has(name) && !SafeExecutionEnv.isCodevalancheDesktopUpdateCredentialKey(name),
  )
  assert.deepEqual(
    inherited.map((name) => `${name} (${PRODUCT_CREDENTIAL_NAMES.get(name)!.join(", ")})`),
    [],
    "credentials the product reads that every child would inherit: add them to CODEVALANCHE_DESKTOP_CHILD_ENV_SECRET_DENYLIST, or review them above",
  )
})

// Lot G — G3 (SEC-04)
test("no credential the product reads reaches any official child, in any spelling", () => {
  // Judged by VALUE: every spelling carries its own sentinel, so a renamed or
  // re-cased copy is caught too, while a builder that sets one of these names
  // to a value it was handed (the DeepSeek child's per-run engine token under
  // `CODEVALANCHE_LOCAL_ENGINE_API_KEY`) is not a leak of the ambient one.
  const { env, sentinels } = sidecarEnvironment([...PRODUCT_CHILD_SECRETS, "CREATOR_DESKTOP_UPDATE_FEED_AUTHORIZATION"])
  // The runtime WRAPPERS (`…ExecutionEnv`, not the harness `…ChildEnv`) are
  // handed the two secret-authority locators on purpose, to resolve a
  // credential without holding its value (`createSafeCodevalancheDesktopExecutionEnv`).
  const handedToWrappers = new Set(["CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH", "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH"])
  for (const [builder, child] of officialChildren(env)) {
    for (const [key, value] of Object.entries(child)) {
      if (/ExecutionEnv$/u.test(builder) && handedToWrappers.has(key)) continue
      for (const sentinel of sentinels) {
        assert.ok(!value.includes(sentinel), `${builder} passes a product credential to its child under ${key}`)
      }
    }
  }
})
