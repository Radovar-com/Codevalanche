import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import test from "node:test"
import { redactExternalAgentText } from "../../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { redactCodevalancheAgentApiStructure } from "../../lib/agent/codevalancheAgentApiTextRedaction.ts"
import { redactSecretLikeJsonLines, redactSecretLikePlainText, redactSecretLikeStructure } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"

test("D1 keeps assignment names, quotes, fences and unrelated text while hiding values", () => {
  const value = '```env\nOPENAI_API_KEY=r08-false-value\nPASSWORD="r08-false-quoted"\nSECRET=\'r08-false-single\'\nPORT=3000\n```'
  const hidden = redactSecretLikePlainText(value)
  assert.equal(hidden, '```env\nOPENAI_API_KEY=[REDACTED]\nPASSWORD="[REDACTED]"\nSECRET=\'[REDACTED]\'\nPORT=3000\n```')
  assert.equal(redactSecretLikePlainText('API_KEY=x,PORT=3000', { policy: "api" }), 'API_KEY=[REDACTED],PORT=3000')
})

test("ordinary code is never altered: only real assignments of literal values are hidden (owner decision, 4 Oct 2026)", () => {
  // Comparisons and other operators are not assignments.
  for (const code of [
    'if token == "abc":', 'if (token === "abc") {', 'while password != "x":', 'assert TOKEN <= limit',
    'const pick = (token) => token', 'filter(SECRET >= 3)',
  ]) assert.equal(redactSecretLikePlainText(code), code, code)
  // A right-hand side that is code, not a literal, is not a secret value.
  for (const code of [
    "token = await getToken()", "token = getToken()", 'password = os.environ["PW"]', "api_key = self.api_key",
    "TOKEN = config.auth.token", "SECRET = None", "password = null", "API_KEY=$OPENAI_API_KEY", "TOKEN = {", "token = [",
  ]) assert.equal(redactSecretLikePlainText(code), code, code)
  // Literal values in real assignments stay hidden, quoted or bare.
  assert.equal(redactSecretLikePlainText("API_KEY=r08-false-value"), "API_KEY=[REDACTED]")
  assert.equal(redactSecretLikePlainText('export OPENAI_API_KEY="r08-false-quoted"'), 'export OPENAI_API_KEY="[REDACTED]"')
  assert.equal(redactSecretLikePlainText('password = "hunter2-false"'), 'password = "[REDACTED]"')
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyMDgtZmFsc2UifQ.r08falsesignaturevalue000"
  assert.equal(redactSecretLikePlainText("TOKEN=" + jwt), "TOKEN=[REDACTED]")
  assert.equal(redactSecretLikePlainText("API_KEY=x,PORT=3000", { policy: "api" }), "API_KEY=[REDACTED],PORT=3000")
})

test("provider's 13 existing credential forms stay hidden, including Unicode-escaped JSON values", () => {
  const shapes = [
    'API_KEY=r08-false-value', 'TOKEN="r08-false-quoted"', "SECRET='r08-false-single'", 'password=r08-false-password',
    'sk-r08_false_key', 'ghp_r08_false_github', 'AIza' + 'r08FalseGoogle'.repeat(3), 'ya29.' + 'r08FalseOAuth'.repeat(3),
    'GOCSPX-r08_false_client', '1//' + 'r08FalseRefresh'.repeat(3), 'Authorization: Bearer r08-false-bearer',
    'Authorization: Basic r08-false-basic', '{"password":"r08-false-json-key"}',
  ]
  for (const value of shapes) {
    const source = JSON.stringify({ type: "completed", id: "fixture-id", text: value })
    const unicode = source.replace(JSON.stringify(value), '"' + [...value].map((char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, "0")).join("") + '"')
    for (const line of [source, unicode]) {
      const output = redactExternalAgentText(line)
      const parsed = JSON.parse(output)
      assert.equal(parsed.id, "fixture-id")
      assert.equal(parsed.type, "completed")
      assert.ok(parsed.text.includes("[REDACTED]"), value)
      assert.ok(!parsed.text.includes("r08-false") && !parsed.text.includes("r08False"), value)
    }
  }
})

test("redaction preserves JSON number tokens, duplicate fields, key names, CRLF and stable values", () => {
  const line = '{ "seq":900719925474099312345, "weight":1e3, "text":"SECRET=r08-false\\r\\nPORT=3000", "password":"r08-false-a", "password":"r08-false-b" }\r\n'
  const result = redactExternalAgentText(line)
  assert.ok(result.includes('"seq":900719925474099312345'))
  assert.ok(result.includes('"weight":1e3'))
  assert.ok(result.endsWith(" }\r\n"))
  assert.equal((result.match(/"password"/gu) ?? []).length, 2)
  assert.ok(!result.includes("r08-false"))
  assert.equal(JSON.parse(result).text, "SECRET=[REDACTED]\r\nPORT=3000")
  const unchanged = ' {"input_tokens":3000,"text":"ordinary content","null":null,"flag":false} \r\n'
  assert.equal(redactSecretLikeJsonLines(unchanged), unchanged)
})

test("API and streamed client redaction preserve a nested JSON frame and use existing owner key policy", () => {
  const frame = JSON.stringify({ text: "OPENAI_API_KEY=r08-false-value\nPORT=3000", status: "completed", exitCode: 0 })
  const source = { events: [{ kind: "tool.stdout", payload: { chunk: frame } }], password: "owner-key-rule-was-not-enabled" }
  const redacted = redactCodevalancheAgentApiStructure(source)
  const parsed = JSON.parse(redacted.events[0]!.payload.chunk)
  assert.equal(parsed.text, "OPENAI_API_KEY=[REDACTED]\nPORT=3000")
  assert.equal(parsed.status, "completed")
  assert.equal(parsed.exitCode, 0)
  assert.equal(redacted.password, source.password)
  assert.equal(source.events[0]!.payload.chunk, frame)
  const safe = { values: [null, true, 4, "ordinary"], nested: { id: "unchanged" } }
  assert.equal(redactSecretLikeStructure(safe), safe)
})

test("structured evidence masks exact metadata fields and provider values together", () => {
  const marker = "[codevalanche-control-plane-redacted]"
  const fields = new Map([
    ["session_id", marker],
    ["sessionId", marker],
    ["cwd", marker],
    ["claude_code_version", marker],
  ])
  const fixture = JSON.parse('{"session_id":"fixture-run","SessionId":"visible-case","output":[{"sessionId":42,"cwd":["fixture"],"claude_code_version":null,"token":"fixture","message":"ordinary","__proto__":{"id":"fixture"}}]}')
  const result = redactSecretLikeStructure(fixture, { policy: "provider", keyRule: true }, fields)

  assert.deepEqual(result, JSON.parse('{"session_id":"' + marker + '","SessionId":"visible-case","output":[{"sessionId":"' + marker + '","cwd":"' + marker + '","claude_code_version":"' + marker + '","token":"[REDACTED]","message":"ordinary","__proto__":{"id":"fixture"}}]}'))
  assert.notEqual(result.output[0].__proto__, fixture.output[0].__proto__)
  assert.equal(fixture.session_id, "fixture-run")
  assert.equal(fixture.output[0].token, "fixture")
})

test("32 KB secret-bearing frames stay under the hot-path budget", () => {
  const line = JSON.stringify({ type: "completed", output: "ordinary\n".repeat(3600) + "SECRET=r08-false-value\nPORT=3000" })
  const durations: number[] = []
  for (let index = 0; index < 7; index++) {
    const started = performance.now()
    const result = redactSecretLikeJsonLines(line)
    durations.push(performance.now() - started)
    assert.equal(JSON.parse(result).type, "completed")
  }
  durations.sort((a, b) => a - b)
  assert.ok(durations[3]! < 250, `median ${durations[3]} ms`)
})

test("a literal stays hidden whatever symbols it carries; code is recognised by shape, not by a bracket somewhere", () => {
  for (const literal of [
    "DB_PASSWORD=Xy7{kq]9Lm", "PASSWORD=p@ss(w0rd)2026", "API_KEY=$3cr3tV4lue", "PASSWORD=!ChangeMe123",
    "PASSWORD=john.doe1985", "TOKEN=*hunter2*", "STRIPE_SECRET=whsec.live.abc", "PASSWORD=hunter2",
  ]) assert.equal(redactSecretLikePlainText(literal), `${literal.slice(0, literal.indexOf("=") + 1)}[REDACTED]`, literal)
  for (const code of [
    "TOKEN=${{", "API_KEY=${OPENAI_API_KEY}", "TOKEN=%GITHUB_TOKEN%", "token = response.json()", "api_key = args.api_key",
    "token = &self.token", "SECRET_KEY = env(", "TOKEN=$(cat", "password = input(", "token = new",
  ]) assert.equal(redactSecretLikePlainText(code), code, code)
})
