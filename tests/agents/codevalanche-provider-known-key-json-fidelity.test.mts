import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import ts from "typescript"
import { redactExternalAgentText } from "../../lib/agent/codevalancheAgentExternalAgentRunHelpers.ts"

async function productionCredentialClosure(relative: string, name: string, key: string): Promise<(text: string) => string> {
  const source = ts.createSourceFile(relative, await fs.readFile(path.join(process.cwd(), relative), "utf8"), ts.ScriptTarget.Latest, true)
  let expression: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) expression = node.initializer
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(expression, "exercise the production closure rather than duplicating its masking logic")
  const code = ts.transpileModule(`const closure = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  // Connections: Codex captures the key once (`capturedKey`: the API key, or a gateway connection's own key).
  return new Function("key", "apiKey", "capturedKey", "redactExternalAgentText", "redactExternalAgentProviderText", code + "; return closure;")(key, key, key, redactExternalAgentText, redactExternalAgentText)
}

for (const [family, file, closure] of [
  ["Codex", "lib/desktop/codexCliRunAdmission.ts", "redactExternalAgentText"],
] as const) {
  test(`${family} known-key control preserves native identity while masking a false string credential`, async () => {
    const redact = await productionCredentialClosure(file, closure, "false-key-r08")
    const result = JSON.parse(redact(JSON.stringify({ type: "turn.failed", id: "false-native-id", status: 401, message: "credential false-key-r08 was rejected" })))
    assert.equal(result.type, "turn.failed")
    assert.equal(result.id, "false-native-id")
    assert.equal(result.status, 401)
    assert.equal(result.message, "credential [REDACTED] was rejected")
  })

  test(`${family} known-key JSON redaction preserves numeric tokens schema keys and duplicate fields`, async () => {
    const redact = await productionCredentialClosure(file, closure, "401")
    const source = '{ "401":"ordinary", "id":"false-native-id", "status":401, "seq":900719925474099312345, "weight":1e3, "text":"credential 401 rejected", "same":1, "same":2 }\r\n'
    const result = redact(source)
    assert.doesNotThrow(() => JSON.parse(result))
    assert.equal(result, source.replace('"credential 401 rejected"', '"credential [REDACTED] rejected"'))
  })

  test(`${family} known-key masking matches decoded escaped string values without changing other JSON`, async () => {
    for (const key of ['false"quoted\\key', "401"]) {
      const redact = await productionCredentialClosure(file, closure, key)
      const encoded = key === "401" ? '"\\u0034\\u0030\\u0031"' : JSON.stringify(key)
      const source = '{ "id":"false-native-id", "status":401, "text":' + encoded + ' }'
      assert.equal(redact(source), source.replace(encoded, '"[REDACTED]"'))
    }
  })

  test(`${family} plain-text known credential masking retains its existing literal policy`, async () => {
    const redact = await productionCredentialClosure(file, closure, "false-key-r08")
    assert.equal(redact("failed with false-key-r08; ordinary source remains"), "failed with [REDACTED]; ordinary source remains")
  })
}
