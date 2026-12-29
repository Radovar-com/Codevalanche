import assert from "node:assert/strict"
import test from "node:test"
import { redactSecretLikePlainText } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"

test("the whole text keeps code as it is and hides a literal value", async () => {
  const code = [
    // Code and operators: never altered (owner decision, 4 Oct 2026).
    'if token == "abc":', "token = await getToken()", "token = getToken()", "api_key = self.api_key",
    "SECRET = None", "API_KEY=$OPENAI_API_KEY", "const pick = (token) => token", "assert TOKEN <= limit",
    'password = os.environ["PW"]', "TOKEN = config.auth.token", "token=>token", "TOKEN =~ /x/",
  ]
  const literal = [
    // Literal values: hidden, brackets and symbols inside included.
    "API_KEY=r08-false-value", "DB_PASSWORD=Xy7{kq]9Lm", "PASSWORD=p@ss(w0rd)2026", "API_KEY=$3cr3tV4lue",
    "PASSWORD=!ChangeMe123 tail", "PASSWORD=john.doe1985", "TOKEN=*hunter2*", "STRIPE_SECRET=whsec.live.abc;x",
  ]
  for (const text of code) assert.equal(redactSecretLikePlainText(text), text, text)
  for (const text of literal) assert.match(redactSecretLikePlainText(text), /\[REDACTED\]/u, text)
})

test("a name passed through under its own name, or an expression that goes on, is code in the whole text", async () => {
  const code = [
    'PASSWORD=~hunter2', 'TOKEN==fixtureEqualsValue', 'SECRET=>fixtureGreaterValue', 'PASSWORD=`hunter2Secret`',
    // AC3: these same bytes are strict on diagnostic surfaces, but keep the owner's model-output policy here.
    'PASSWORD=hunter2 (rejected by server)', 'TOKEN=abc123xyz - expired',
    'export GITHUB_TOKEN=hunter2token && git push', 'API_KEY=$Summer2026', 'SECRET=user.s3cr3tvalue',
    "self.password = password", "this.token = token;", "api_key = apiKey", "OPENAI_API_KEY = openai_api_key",
    "token = isAdmin ? adminToken : userToken", "password = a + b", "secret = left == right", "token = first || second",
  ]
  const literal = ["password = hunter2", "password = hunter2 # note", "PASSWORD=hunter2;x", "token = abc123 tail"]
  for (const text of [...code, ...literal]) {
    const expected = code.includes(text) ? text : redactSecretLikePlainText(text)
    assert.equal(redactSecretLikePlainText(text), expected, `whole text: ${text}`)
    if (literal.includes(text)) assert.ok(expected.includes("[REDACTED]"), `a literal stays hidden: ${text}`)
  }
})
