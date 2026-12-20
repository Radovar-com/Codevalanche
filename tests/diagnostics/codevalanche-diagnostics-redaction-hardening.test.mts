/**
 * Findings from an independent security review of this pipeline, each turned
 * into the test that would have caught it.
 *
 * The headline one: the guard that stopped a rule from eating its own output
 * matched the OPEN prefix `[redacted:`, not the placeholder grammar. So any
 * value beginning with those ten characters was skipped by five rules — and
 * because the audit pass ran the same table, the export gate waved it through.
 * Codevalanche's own redacted output is full of `[redacted:…]`, so a user pasting a
 * preview into the description box immunised every secret on those lines.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { redactCodevalancheDesktopTerminalText } from "../../lib/desktop/codevalancheDesktopTerminalRedaction.ts"

import {
  redactCodevalancheDiagnosticText,
  redactCodevalancheDiagnosticTextStrict,
  redactCodevalancheDiagnosticValue,
  scanCodevalancheDiagnosticSecrets,
} from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"

function assertScrubbed(input: string, secret: string, label = input) {
  const result = redactCodevalancheDiagnosticText(input)
  assert.ok(!result.text.includes(secret), `secret survived: ${label} -> ${result.text}`)
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [], `re-scan dirty: ${result.text}`)
}

test("a counterfeit placeholder does not disarm the rule that would have caught it", () => {
  const cases: readonly [string, string][] = [
    ["authorization: [redacted:z] Bearer AAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAA"],
    ["Cookie: [redacted:z] session=abc123def456", "abc123def456"],
    ['api_key = "[redacted:z]LIVEKEYVALUE1234"', "LIVEKEYVALUE1234"],
    ["password: '[redacted:z]hunter2secret'", "hunter2secret"],
    ["https://[redacted:z]user:pw0rd@host/x", "pw0rd"],
    ["?access_token=[redacted:z]TOKENVALUE12345", "TOKENVALUE12345"],
    // Not a kind Codevalanche emits, and not a kind at all.
    ["authorization: [redacted:] Bearer AAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAA"],
    ["authorization: [redacted:provider_key extra] Bearer AAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAA"],
  ]
  for (const [input, secret] of cases) assertScrubbed(input, secret)
})

test("a genuine placeholder is still left alone, so redaction stays idempotent", () => {
  const once = redactCodevalancheDiagnosticText("Authorization: Bearer sk-ant-api03-QQfB7mZ2pLxNvR8sK1tYwE4d")
  assert.equal(redactCodevalancheDiagnosticText(once.text).text, once.text)
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(once.text), [])
})

test("the audit does not inherit the rewrite's excuses", () => {
  // The rewrite is allowed to skip its own output. The audit is not allowed to
  // skip anything: it strips real placeholders and then looks with no guard.
  assert.ok(
    scanCodevalancheDiagnosticSecrets("authorization: [redacted:z] Bearer AAAAAAAAAAAAAAAAAAAAAA").length > 0,
    "the audit accepted a counterfeit placeholder",
  )
  assert.deepEqual(
    scanCodevalancheDiagnosticSecrets("Authorization: [redacted:authorization] and then some prose"),
    [],
    "the audit must not flag prose that merely follows a real placeholder",
  )
})

test("no input shape makes the assignment rule quadratic", () => {
  // An unbroken run of key-ish characters with no separator was the killer:
  // 4 KB took nearly four seconds, and the route pasted five of them together.
  for (const seed of ["auth_", "token.", "secret-", "refresh_handler.", "com.example.token."]) {
    const input = seed.repeat(Math.ceil(8000 / seed.length))
    const startedAt = performance.now()
    redactCodevalancheDiagnosticText(input)
    scanCodevalancheDiagnosticSecrets(input)
    const elapsed = performance.now() - startedAt
    assert.ok(elapsed < 500, `"${seed}" × 8 KB took ${elapsed.toFixed(0)}ms`)
  }
})

test("a large document is scanned in full, not merely up to a cap", () => {
  const secret = "sk-ant-api03-QQfB7mZ2pLxNvR8sK1tYwE4dJ6hG9cA0uI3oP5nX7bV2mQ"
  const buried = `${"harmless line\n".repeat(4000)}${secret}\n${"trailing\n".repeat(100)}`
  assert.ok(
    scanCodevalancheDiagnosticSecrets(buried).length > 0,
    "a secret past the per-chunk cap escaped the audit",
  )
  const redacted = redactCodevalancheDiagnosticText(buried)
  assert.ok(!redacted.text.includes(secret))
  assert.ok(redacted.text.includes("trailing"), "the tail of the document survived")
})

test("provider keys are caught whatever their case and however short", () => {
  for (const [label, value] of [
    ["uppercase anthropic", "SK-ANT-API03-QQFB7MZ2PLXNVR8SK1TYWE4DJ6HG9CA0UI3OP5NX7BV2MQ"],
    ["mixed github", "GhP_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"],
    ["short google", "AIzaCANARY12345678901234567"],
    ["short stripe", "sk_live_51AbCdEfGh"],
    ["short huggingface", "hf_AbCdEfGhIjKlMnOpQrSt"],
  ] as const) {
    assertScrubbed(`value ${value} here`, value, label)
  }
})

test("a PGP private key block is a private key too", () => {
  const block = [
    "-----BEGIN PGP PRIVATE KEY BLOCK-----",
    "lQOYBGX1AAABCADCANARYPGPBODY0123456789abcdefghijklmnopqrstuvwxyz",
    "-----END PGP PRIVATE KEY BLOCK-----",
  ].join("\n")
  assertScrubbed(block, "CANARYPGPBODY")
  assertScrubbed(
    "-----BEGIN OPENSSH PRIVATE KEY-----\nCANARYOPENSSHBODY0123\n-----END OPENSSH PRIVATE KEY-----",
    "CANARYOPENSSHBODY",
  )
})

test("home is normalised on the accounts and shares this pipeline had missed", () => {
  for (const [input, gone] of [
    ["failed reading /root/.ssh/id_rsa", "/root/"],
    ["failed reading \\\\fileserver\\share\\ana\\secrets.txt", "ana"],
    ["failed reading /var/root/Library/x", "/var/root/"],
    ["failed reading file:///C%3A%5CUsers%5Csample-user%5Cworkspace%5C.env", "sample-user"],
    ["failed reading file://%2FUsers%2Fana%2FDeveloper%2Fapp", "ana"],
    ["failed reading file:%2Fhome%2Fsample-user%2Fproject%2F.env", "sample-user"],
    ["failed reading file:%252Fvar%252Froot%252FLibrary%252Fstate", "%252Fvar%252Froot"],
    ["failed reading file:%5C%5Cserver%5Cshare%5Cana%5Csecrets.txt", "server"],
  ] as const) {
    const result = redactCodevalancheDiagnosticText(input)
    assert.ok(!result.text.includes(gone), `${gone} survived: ${result.text}`)
    assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [])
  }
})

test("more key names count as sensitive, including the bare ones", () => {
  for (const [input, secret] of [
    ["key=CANARYVALUE12345", "CANARYVALUE12345"],
    ["dsn: https://abc@sentry.example/42", "abc"],
    ["connection_string=Server=x;Password=CANARYPW1", "CANARYPW1"],
    ["mnemonic: abandon-ability-able-about-above", "abandon-ability-able-about-above"],
    ["seed_phrase='witch collapse practice feed'", "witch collapse practice feed"],
    ["signing_key: CANARYSIGNKEY123", "CANARYSIGNKEY123"],
  ] as const) {
    assertScrubbed(input, secret)
  }
})

test("percent-encoded headers do not slip past the separator", () => {
  assertScrubbed(
    "authorization%3A%20Bearer%20CANARYTOKEN123456",
    "CANARYTOKEN123456",
  )
  assertScrubbed("cookie%3A%20session%3DCANARYSESSION12", "CANARYSESSION12")
})

test("folded authorization and cookie headers do not cross a line boundary", () => {
  assertScrubbed("Authorization:\r\n Bearer CANARYshort123", "CANARYshort123")
  assertScrubbed("Cookie:\r\n session=CANARYsession456", "CANARYsession456")
})

test("a secret is not truncated into something that looks clean", () => {
  // Clipping BEFORE redaction chopped the tail that made a key match, leaving
  // a verbatim prefix behind. Redaction now runs first.
  const secret = "sk-ant-api03-LIVEKEYCANARY0123456789abcdefghij"
  const padded = `${"x".repeat(3990)}${secret}`
  const result = redactCodevalancheDiagnosticText(padded)
  assert.ok(!result.text.includes("sk-ant-api03-LIV"), `a truncated prefix survived: ${result.text.slice(3980, 4060)}`)
})

test("a secret crossing the document ceiling is redacted before output is bounded", () => {
  const secret = "sk-ant-api03-BOUNDARYCANARY0123456789abcdefghijklmnop"
  const input = `${"x".repeat((256 * 1024) - 20)}${secret}${"tail".repeat(2000)}`
  const result = redactCodevalancheDiagnosticText(input)
  assert.ok(!result.text.includes("sk-ant-api03-BOU"), "a secret prefix survived at the output boundary")
  assert.ok(result.text.length <= (256 * 1024) + 1, "the output ceiling moved")
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [])
})

test("nested percent-encoded OAuth query credentials are removed", () => {
  for (const [input, secret] of [
    [
      "next=https%3A%2F%2Flogin.example%2Fcallback%3Fcode%3DCANARYshort123%26return%3Dstudio",
      "CANARYshort123",
    ],
    [
      "next=https%253A%252F%252Flogin.example%252Fcallback%253Fstate%253DCANARYstate456%2526return%253Dstudio",
      "CANARYstate456",
    ],
  ] as const) {
    const result = redactCodevalancheDiagnosticText(input)
    assert.ok(!result.text.includes(secret), `encoded credential survived: ${result.text}`)
    assert.deepEqual(scanCodevalancheDiagnosticSecrets(result.text), [])
  }
})

test("a finding names the rule and the key, never the document around it", () => {
  const findings = scanCodevalancheDiagnosticSecrets(
    "deadbeefcafebabe0123456789abcdef_apikey: CANARYSECRETVALUE",
  )
  assert.ok(findings.length > 0)
  const encoded = JSON.stringify(findings)
  assert.ok(!encoded.includes("deadbeefcafebabe"), `the finding echoed the document: ${encoded}`)
  assert.ok(!encoded.includes("CANARYSECRETVALUE"))
})

test("strict redaction refuses to return text its own audit still flags", () => {
  assert.equal(redactCodevalancheDiagnosticTextStrict("nothing to see"), "nothing to see")
  const cleaned = redactCodevalancheDiagnosticTextStrict(
    "Authorization: Bearer sk-ant-api03-QQfB7mZ2pLxNvR8sK1tYwE4d",
  )
  assert.deepEqual(scanCodevalancheDiagnosticSecrets(cleaned), [])
})

test("structured redaction covers the fields that hold user content", () => {
  const value = redactCodevalancheDiagnosticValue({
    prompt: "the user's private prompt text",
    content: "a file body",
    clipboard: "whatever was copied",
    messages: ["one", "two"],
    transcript: "a conversation",
    body: "a request body",
    harness: "claude-cli",
  })
  const json = JSON.stringify(value)
  for (const leaked of ["private prompt", "a file body", "whatever was copied", "a conversation", "a request body"]) {
    assert.ok(!json.includes(leaked), `${leaked} survived structured redaction`)
  }
  assert.match(json, /claude-cli/, "an ordinary field is untouched")
})

test("diagnostics and terminal mask the same synthetic provider families", () => {
  const cases = [
    ["Slack configuration", ["xo", "xe-"].join("") + "9".repeat(12)],
    ["Slack organization", ["xo", "xo-"].join("") + "9".repeat(12)],
    ["Groq", ["gs", "k_"].join("") + "Z".repeat(40)],
    ["legacy OpenAI with a dashed body", ["s", "k-"].join("") + "XY-d_7".repeat(4)],
    ["Google with a long body", ["AI", "za"].join("") + "W".repeat(38)],
  ]
  const found: string[] = []
  for (const [label, fake] of cases) {
    const input = `before ${fake} after`
    if (redactCodevalancheDiagnosticTextStrict(input) !== "before [redacted:provider_key] after") {
      found.push(`diagnostic: ${label}`)
    }
    if (redactCodevalancheDesktopTerminalText(input) !== "before <redacted> after") {
      found.push(`terminal: ${label}`)
    }
  }
  assert.deepEqual(found, [])
})
