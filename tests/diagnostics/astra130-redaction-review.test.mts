import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import {
  redactCodevalancheDiagnosticTextStrict,
  redactCodevalancheDiagnosticValue,
  scanCodevalancheDiagnosticSecrets,
} from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"
import { disposeAllKernelHosts, requestFromKernelHost } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"

const executablePath = process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH ?? path.resolve("desktop/native/rust/target/release", process.platform === "win32" ? "codevalanche-native-host.exe" : "codevalanche-native-host")
const units = (value: string) => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index))
async function native(text: string, value: unknown = null) {
  const result = await requestFromKernelHost({
    executablePath, capabilities: ["workspace_write"], maxResponseFrameBytes: 64 * 1024 * 1024,
    request: { type: "desktopDiagnosticPack", request: { operation: "redactionContract", textUnits: units(text), jsonText: JSON.stringify(value) } },
  })
  assert.equal(result.result, "desktopDiagnosticPack")
  return result.response as { textUnits: number[]; scan: boolean; redactedJson: string }
}
async function equal(text: string, label: string) {
  const expected = redactCodevalancheDiagnosticTextStrict(text)
  const actual = await native(text)
  assert.deepEqual(actual.textUnits, units(expected), label)
  assert.equal(actual.scan, scanCodevalancheDiagnosticSecrets(text).length > 0, label + " audit")
  // Compare the second pass rather than assuming the baseline is idempotent.
  assert.deepEqual((await native(expected)).textUnits, units(redactCodevalancheDiagnosticTextStrict(expected)), label + " second pass")
}

test("redaction review: ECMAScript whitespace, line terminators, case folding and surrogate units", async () => {
  const spaces = ["", " ", "\t", "\r", "\n", "\r\n", "\v", "\f", "\u00a0", "\u0085", "\u1680", "\u2000", "\u2028", "\u2029", "\ufeff", "\ud800", "\udc00", "🙂", "%20"]
  const forms = ["Authorization:", "cookie=", "password:", "?token=", "https://user:"]
  for (const [index, space] of spaces.entries()) for (const prefix of forms) {
    await equal(`${space}${prefix}${space}SecretAbC012345678901234567890123456789${space}@example.org/end`, `whitespace ${index} ${prefix}`)
  }
  for (const char of ["K", "ſ", "İ", "ı", "Ω", "ß", "é", "\ud800", "\udc00"]) {
    for (const form of [`${char}eyJabcdefgh.abcdefgh.abcdefgh`, `s${char}-ant-ABCDEFGH`, `api${char}ey=secret`, `${char}person@example.org`, `http${char}://user:secret@example.org`, `${char}AUTHORIZATION: SECRET`]) await equal(form, `case fold ${units(char)}`)
  }
})

test("redaction review: newline chunk boundaries retain folded and quoted credential context", async () => {
  const sensitive = [
    "Authorization:\r\n  Bearer sk-ant-ABCDEFGH\n",
    "Cookie:\n\t session=AbcDef123456789; other=value\n",
    'apiKey="' + "secret ".repeat(700) + '"\n',
    "-----BEGIN OPENSSH PRIVATE KEY-----\n" + "Abcdef0123456789\n".repeat(300) + "-----END OPENSSH PRIVATE KEY-----\n",
    "?token=" + "Abcd0123".repeat(550) + "&done=true\n",
  ]
  for (const prefixLength of [3980, 3999, 4000, 4001, 7999]) for (const [index, secret] of sensitive.entries()) {
    await equal("z".repeat(prefixLength) + "\n" + secret + "end", `chunk ${prefixLength} secret ${index}`)
  }
})

test("redaction review: placeholder grammar, encoded separators, overlapping matches and sparse controls", async () => {
  const markers = ["[redacted:unsafe]", "[redacted:authorization]", "[redacted:cookie]", "[redacted:z]", "[redacted:apiKey=secret]", "[redacted:authorization]\n", "[redacted:provider_key extra]", "[redacted:" + "x".repeat(64) + "]"]
  for (const marker of markers) for (const text of [
    `authorization%3A%20'${marker}' sk-ant-ABCDEFGH`,
    `password="${marker}SecretValue" cookie=${marker}notsecret`,
    `https://${marker}person:secret@example.org?token=${marker}secret%2526end=true`,
    `${marker} person@example.org\u0000sk-ant-ABCDEFGH\u2028token=secret`,
  ]) await equal(text, `placeholder ${marker}`)
  for (const token of ["a".repeat(47), "a".repeat(48), "ABcd0123".repeat(5), "Abcd0123/".repeat(5), "Abcd0123".repeat(5) + "="]) {
    for (const prefix of ["", "-", "/", "=", "_", "\ud800", "\udc00"]) await equal(prefix + token + prefix, "entropy classes")
  }
})

test("redaction review: ceiling, UTF-16 clipping and placeholder closure match Node", async () => {
  const ceiling = 256 * 1024
  for (const offset of [-32, -12, -1, 0, 1, 3990, 4000]) {
    await equal(" \n".repeat(Math.floor((ceiling + offset) / 2)) + "password=\"secret-value\"\ud800🙂tail", `ceiling ${offset}`)
  }
})

test("redaction review: structured keys, integer order, collisions, Unicode and depth match Node", async () => {
  const values: unknown[] = [
    JSON.parse('{"10":"ten","2":"two","0":"zero","01":"not index","4294967294":"last index","4294967295":"not index","__proto__":{"safe":1},"constructor":"ordinary","prototype":"ordinary"}'),
    { "person@example.org": 1, "other@example.org": 2, "[redacted:email]": 3, "Password": false, "hasApiKey": true },
    Object.fromEntries(["contentType", "CONTENT-TYPE", " contentType ", "\ufeffcontent\u00a0", "\u0085content", "\ud800prompt", "output\udc00", "message", "messages", "source", "resource"].map(key => [key, "example content"])),
    { "\ud800": "\udc00", "🙂": "secret=42", "safe": [true, false, -0, 1e30, 1e-7, null, "person@example.org"] },
    Object.fromEntries(Array.from({ length: 102 }, (_, index) => [String(101 - index), index])),
    Array.from({ length: 103 }, (_, index) => ({ index, text: "contents", contentType: "text/plain" })),
  ]
  let deep: unknown = { safe: "tail", token: "redact" }
  for (let depth = 0; depth < 15; depth++) { deep = { child: [deep] }; values.push(deep) }
  for (const [index, value] of values.entries()) {
    const normalized = JSON.parse(JSON.stringify(value))
    const expected = JSON.stringify(redactCodevalancheDiagnosticValue(normalized), null, 2) + "\n"
    assert.equal((await native("", value)).redactedJson, expected, `structured ${index}`)
  }
})

test("redaction review: deterministic mixed corpus retains replacement spans and audit results", async () => {
  let state = 0x130127
  const next = (length: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % length }
  const chunks = ["plain.", "🙂", "\ud800", "\udc00", "K", "ſ", "\u0085", "\u2028", "\ufeff", "\r\n\t", "\n", " ", "%20", "'", '"', "]", "[redacted:email]", "[redacted:wrong]", "person@example.org", "sk-ant-ABCDEFGH", "?token=SecretValue&done=yes", "password=false", "apiKey='secret-value'", "Authorization:\r\n  Bearer secret", "Cookie=session=secret", "http://u:p@example.org", "C:\\Users\\A Name\\app", "/home/name/app", "seed phrase: one two three four five six seven eight nine ten eleven twelve", "Abcd0123".repeat(6)]
  for (let index = 0; index < 400; index++) {
    const text = Array.from({ length: 1 + next(12) }, () => chunks[next(chunks.length)]).join("")
    await equal(text, `mixed deterministic sample ${index}`)
  }
})

test.after(() => disposeAllKernelHosts())
