/** Characterization first; this same corpus executes on the real Rust helper. */
import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { redactCodevalancheDiagnosticTextStrict, redactCodevalancheDiagnosticValue, scanCodevalancheDiagnosticSecrets } from "../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts"
import { disposeAllKernelHosts, requestFromKernelHost } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
const backend = process.env.CODEVALANCHE_DESKTOP_API_BACKEND ?? "node"
const nativeHost = process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH ?? path.resolve("desktop/native/rust/target/release", process.platform === "win32" ? "codevalanche-native-host.exe" : "codevalanche-native-host")
const units = (value: string) => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index))
async function native(input: Record<string, unknown>) {
  const result = await requestFromKernelHost({ executablePath: nativeHost, capabilities: ["workspace_write"], request: { type: "desktopDiagnosticPack", request: { operation: "redactionContract", ...input } } })
  assert.equal(result.result, "desktopDiagnosticPack")
  return result.response as { textUnits: number[]; scan: boolean; redactedJson: string }
}
const providers = ["sk-ant-ABCDEFGH", "sk-proj-ABCDEFGH", "sk-AbCdEfGh1234", "pk_live_AbCdEfGh", "GhP_AbCdEfGh1234", "github_pat_AbCdEfGh12345678", "AIzaAbCdEfGh12345678", "xoxb-1234567890", "AKIA1234567890AB", "glpat-AbCdEfGh1234", "hf_AbCdEfGh123456789012", "npm_AbCdEfGh123456789012", "ya29.AbCdEfGh12345678", "dop_v1_" + "abcdef01".repeat(4)]
const textCases = [
  "", "ordinary explanatory text", "🙂\ud800 abc \udc00", "apiKey: false", "apiKey: null", "apiKey: true", "apiKey: 42",
  "Authorization: Bearer abcdef123456", "authorization%3A%20Bearer%20abcdef123456", "Authorization:\r\n  Bearer abcdef123456", "Cookie: abc=123; def=456", "set-cookie: abc=123",
  "api_key=\"secret-value\"", "password: 'hunter2'", "KEY=abc123", "token%3D%20value123", "seed_phrase=abandon ability able about above absent absorb abstract absurd abuse access accident", "my seed is abandon ability able about above absent absorb abstract absurd abuse access accident",
  "https://user:password@example.org/path", "https://user@example.org/path", "?access_token=abc123&ok=yes", "%253Ftoken%253Dabc123%2526ok%253Dyes", "mail person@example.org end",
  "eyJabcdefgh.abcdefghijk.abcdefghijk", "a".repeat(40), "a".repeat(48), "AbCdef0123456789".repeat(4), "path/to/three/sections/AbCdef0123456789somefile",
  "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc", "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----",
  ...providers, ...providers.map(secret => `Authorization: Bearer ${secret}`),
  ...["[redacted:z]", "[redacted:]", "[redacted:provider_key extra]", "[redacted:authorization]"].flatMap(marker => [`authorization: ${marker} Bearer ABCDEFGH1234`, `password='${marker}hunter2'`, `?token=${marker}ABC123`, `https://${marker}user:password@host/x`]),
  ...["/Users/ana/Developer/app", "/home/ana/work/app", "/root/.ssh/id_rsa", "/var/root/Library/x", "C:\\Users\\Ana Popescu\\AppData\\x", "\\\\server\\share\\ana\\file", "file:///C%3A%5CUsers%5Cana%5Cworkspace", "file://%2FUsers%2Fana%2FDeveloper", "%252Fhome%252Fana%252Fwork", "%2Fvar%2Froot%2Fwork"],
  "harmless\n".repeat(500) + "Authorization:\r\n  Bearer ABCDEFGH1234\nend", "safe\n".repeat(70_000) + "sk-ant-ABCDEFGH", "a".repeat(256 * 1024 - 8) + "password=\"secret-value\" trailing", "auth_".repeat(1600),
]
for (const [index, text] of textCases.entries()) test(`[${backend}] diagnostic text corpus ${index}`, async () => {
  const expected = redactCodevalancheDiagnosticTextStrict(text)
  const expectedScan = scanCodevalancheDiagnosticSecrets(text).length > 0
  if (backend === "rust") {
    const actual = await native({ textUnits: units(text) }); assert.deepEqual(actual.textUnits, units(expected)); assert.equal(actual.scan, expectedScan)
  } else { assert.equal(redactCodevalancheDiagnosticTextStrict(text), expected); assert.equal(scanCodevalancheDiagnosticSecrets(text).length > 0, expectedScan) }
  assert.equal(scanCodevalancheDiagnosticSecrets(expected).length, 0)
  assert.equal(redactCodevalancheDiagnosticTextStrict(expected), expected)
})
const values: unknown[] = [null, true, false, 42, -0, "\ud800", ["sk-ant-ABCDEFGH", { apiKey: 7, hasApiKey: false, contentType: "image/png" }],
  JSON.parse('{"z":1,"2":"two","1":"one","__proto__":{"secret":"x"},"safe":"/home/ana/work","email@example.org":1,"other@example.org":2}'),
  Object.fromEntries(["prompt", "content", "clipboard", "transcript", "conversation", "requestBody", "responseBody", "fileBytes", "fileText", "body", "message", "messages", "text", "input", "output", "completion", "diff", "patch", "source", "content-type", "content_length", "contentEncoding", "contentDisposition", "pwd", "connectionString"].map(key => [key, "work value"])),
  Array.from({ length: 105 }, (_, index) => ({ index, token: "s" })), Object.fromEntries(Array.from({ length: 105 }, (_, index) => ["field" + index, index])),
]
let deep: unknown = "tail"; for (let index = 0; index < 15; index++) deep = { child: deep }; values.push(deep)
for (const [index, value] of values.entries()) test(`[${backend}] diagnostic structured corpus ${index}`, async () => {
  const raw = JSON.stringify(value); const expected = JSON.stringify(redactCodevalancheDiagnosticValue(JSON.parse(raw)), null, 2) + "\n"
  if (backend === "rust") assert.equal((await native({ jsonText: raw })).redactedJson, expected)
  else assert.equal(JSON.stringify(redactCodevalancheDiagnosticValue(JSON.parse(raw)), null, 2) + "\n", expected)
})
test.after(() => disposeAllKernelHosts())
