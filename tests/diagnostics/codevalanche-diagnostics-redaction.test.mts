/**
 * Adversarial tests for the one pipeline every diagnostic byte passes through.
 *
 * The property under test is not "the regex matched". It is: after redaction,
 * a second, independent scan of the same text finds nothing. That is what the
 * export gate relies on, so every case here asserts BOTH the value is gone and
 * the re-scan is clean.
 */

import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX,
  redactCodevalancheDiagnosticText,
  redactCodevalancheDiagnosticValue,
  scanCodevalancheDiagnosticSecrets,
  maskCodevalancheDiagnosticIdentifier,
} from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"

/** Reads as a fake at sight. Joined here so that no key scanner finds a whole key in this file. */
const notAKey = (prefix: string, length: number) => prefix + "NotARealKey0".repeat(9).slice(0, length)

/** Fake, but every one of them has the real shape and the real length. */
const SECRETS = {
  openai: notAKey("sk-proj-", 48),
  anthropic: notAKey("sk-ant-api03-", 95),
  githubClassic: "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8",
  githubFine: "github_pat_11ABCDEFG0aBcDeFgHiJkL_M2n3O4p5Q6r7S8t9U0vW1x2Y3z4A5b6C7d8E9f0G",
  google: notAKey("AIza", 35),
  slack: notAKey("xoxb-", 52),
  aws: "AKIAIOSFODNN7EXAMPLE",
  awsSecret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  gitlab: notAKey("glpat-", 20),
  huggingface: notAKey("hf_", 34),
  npm: "npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  stripe: notAKey("sk_live_", 38),
  googleOauth: "ya29.a0AfB_byC1d2E3f4G5h6I7j8K9l0M1n2O3p4Q5r6S7t8U9v0W1x2Y3z4",
  jwt: [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFuYSBQb3AiLCJpYXQiOjE1MTYyMzkwMjJ9",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join("."),
}

function assertScrubbed(input: string, secret: string) {
  const result = redactCodevalancheDiagnosticText(input)
  assert.ok(
    !result.text.includes(secret),
    `secret survived redaction: ${result.text}`,
  )
  assert.ok(result.findings.length > 0, `no finding reported for: ${input}`)
  assert.deepEqual(
    scanCodevalancheDiagnosticSecrets(result.text),
    [],
    `re-scan of redacted text still finds a secret: ${result.text}`,
  )
  return result
}

test("provider API keys are removed in every published shape", () => {
  for (const [label, secret] of Object.entries(SECRETS)) {
    assertScrubbed(`the call failed using ${secret} at 12:04`, secret)
    assertScrubbed(JSON.stringify({ note: `key ${secret}` }), secret)
    assert.ok(label.length > 0)
  }
})

test("a bare token with no surrounding words is still removed", () => {
  assertScrubbed(SECRETS.anthropic, SECRETS.anthropic)
  assertScrubbed(SECRETS.jwt, SECRETS.jwt)
})

test("Authorization and Cookie headers lose their credential, not their name", () => {
  const bearer = assertScrubbed(
    `Authorization: Bearer ${SECRETS.anthropic}`,
    SECRETS.anthropic,
  )
  assert.match(bearer.text, /Authorization/i)

  const basic = assertScrubbed(
    "authorization: Basic YWRtaW46aHVudGVyMg==",
    "YWRtaW46aHVudGVyMg==",
  )
  assert.match(basic.text, /authorization/i)

  assertScrubbed("Cookie: session=abc123def456ghi789; theme=dark", "abc123def456ghi789")
  assertScrubbed(
    "Set-Cookie: refresh=Ab3dEfGh1jK2lM3nO4pQ; HttpOnly",
    "Ab3dEfGh1jK2lM3nO4pQ",
  )
})

test("assignments are redacted across shell, PowerShell, dotenv and JSON syntax", () => {
  assertScrubbed(`ANTHROPIC_API_KEY=${SECRETS.anthropic}`, SECRETS.anthropic)
  assertScrubbed(`export OPENAI_API_KEY="${SECRETS.openai}"`, SECRETS.openai)
  assertScrubbed(`$env:GITHUB_TOKEN='${SECRETS.githubClassic}'`, SECRETS.githubClassic)
  assertScrubbed(`AWS_SECRET_ACCESS_KEY=${SECRETS.awsSecret}`, SECRETS.awsSecret)
  assertScrubbed("REFRESH_TOKEN=r1a2b3c4d5e6f7g8h9i0", "r1a2b3c4d5e6f7g8h9i0")
  assertScrubbed('{"password":"hunter2-correct-horse"}', "hunter2-correct-horse")
  assertScrubbed("db_password: hunter2-correct-horse", "hunter2-correct-horse")
})

test("a PEM private key block never survives", () => {
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF0qN2z4bxkK7hVxRdRXzn0Gk1mQ2",
    "9sKlOoP1qRsTuVwXyZaBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJkLmNoPqRsT",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n")
  assertScrubbed(pem, "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF0qN2z4bxkK7hVxRdRXzn0Gk1mQ2")
})

test("credentials inside URLs are removed while the endpoint stays readable", () => {
  const userinfo = assertScrubbed(
    "connecting to https://codevalanche:hunter2secret@relay.example.com/v1/pair",
    "hunter2secret",
  )
  assert.match(userinfo.text, /relay\.example\.com/)

  const query = assertScrubbed(
    "GET https://api.example.com/v1/run?access_token=Ab3dEfGh1jK2lM3nO4pQ&runId=42",
    "Ab3dEfGh1jK2lM3nO4pQ",
  )
  assert.match(query.text, /runId=42/, "non-credential query params must survive")

  assertScrubbed(
    "postgres://codevalanche:sup3rSecretPw@localhost:5432/codevalanche",
    "sup3rSecretPw",
  )
})

test("email addresses are removed", () => {
  const result = assertScrubbed(
    "signed in as ana.pop+codevalanche@example.com",
    "ana.pop+codevalanche@example.com",
  )
  assert.ok(!result.text.includes("example.com"))
})

test("personal paths are normalised on every platform", () => {
  const mac = redactCodevalancheDiagnosticText("failed to read /Users/ana/Developer/app/x.ts")
  assert.ok(!mac.text.includes("/Users/ana"))
  assert.match(mac.text, /Developer\/app\/x\.ts/, "the useful tail of the path must survive")

  const linux = redactCodevalancheDiagnosticText("failed to read /home/ana/dev/x.ts")
  assert.ok(!linux.text.includes("/home/ana"))

  const windows = redactCodevalancheDiagnosticText("failed to read C:\\Users\\Ana\\dev\\x.ts")
  assert.ok(!windows.text.includes("Ana"))

  assert.deepEqual(scanCodevalancheDiagnosticSecrets(mac.text), [])
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(linux.text), [])
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(windows.text), [])
})

test("a keychain or credential file path is reported as a location, never as content", () => {
  const result = redactCodevalancheDiagnosticText(
    "reading /Users/ana/Library/Keychains/login.keychain-db",
  )
  assert.ok(!result.text.includes("/Users/ana"))
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [])
})

test("long high-entropy runs are removed, but a git commit sha is not", () => {
  const opaque = "Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNlYmF0dGVyeXN0YXBsZXM12345"
  assertScrubbed(`state=${opaque}`, opaque)

  const commit = "cfd3745896434f7f9b2ba980f1293ab5591cef99"
  const result = redactCodevalancheDiagnosticText(`build commit ${commit}`)
  assert.match(result.text, new RegExp(commit), "a 40-hex commit is not a secret")
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [])
})

test("redaction is deterministic and idempotent", () => {
  const input = `key ${SECRETS.openai} for ana@example.com under /Users/ana/x`
  const once = redactCodevalancheDiagnosticText(input)
  const again = redactCodevalancheDiagnosticText(input)
  assert.equal(once.text, again.text, "same input must produce byte-identical output")
  assert.equal(
    redactCodevalancheDiagnosticText(once.text).text,
    once.text,
    "redacting an already-redacted string must change nothing",
  )
})

test("placeholders name the kind and never carry the value", () => {
  const result = redactCodevalancheDiagnosticText(`key ${SECRETS.openai}`)
  assert.ok(result.text.includes(CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX))
  assert.ok(result.findings.every((finding) => !JSON.stringify(finding).includes(SECRETS.openai)))
})

test("structured values are redacted by key name, whatever the value looks like", () => {
  const value = redactCodevalancheDiagnosticValue({
    ok: true,
    attempt: 3,
    apiKey: "12345",
    refresh_token: 987654321,
    headers: { Authorization: "Bearer abc", "content-type": "application/json" },
    nested: [{ password: "x" }, { note: `see ${SECRETS.google}` }],
  }) as Record<string, unknown>

  assert.equal(value.ok, true)
  assert.equal(value.attempt, 3)
  assert.ok(String(value.apiKey).startsWith(CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX))
  assert.ok(String(value.refresh_token).startsWith(CODEVALANCHE_DIAGNOSTIC_REDACTION_PLACEHOLDER_PREFIX))
  const json = JSON.stringify(value)
  assert.ok(!json.includes("12345"))
  assert.ok(!json.includes("987654321"))
  assert.ok(!json.includes(SECRETS.google))
  assert.match(json, /application\/json/)
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(json), [])
})

test("a cyclic or absurdly deep object cannot hang or overflow the pipeline", () => {
  const cyclic: Record<string, unknown> = { name: "root" }
  cyclic.self = cyclic
  const redacted = redactCodevalancheDiagnosticValue(cyclic) as Record<string, unknown>
  assert.equal(redacted.name, "root")
  assert.doesNotThrow(() => JSON.stringify(redacted))

  let deep: Record<string, unknown> = { leaf: SECRETS.openai }
  for (let index = 0; index < 200; index += 1) deep = { child: deep }
  const flattened = JSON.stringify(redactCodevalancheDiagnosticValue(deep))
  assert.ok(!flattened.includes(SECRETS.openai))
})

test("identifiers can be partially masked without becoming useless", () => {
  const masked = maskCodevalancheDiagnosticIdentifier("run_01J9ZQ8K7X2Y3Z4A5B6C7D8E9F")
  assert.ok(masked.startsWith("run_01J9"))
  assert.ok(!masked.includes("9F"))
  assert.equal(maskCodevalancheDiagnosticIdentifier(""), "")
})
