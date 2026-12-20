import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

/**
 * #153 (d), live register 12 Oct 2026: `sidecar.log` wrote 44 lines of
 * `codevalanche_desktop_agent_conversation_messages_persist_failed` with
 * `"error":{"type":"Object","message":"Conversation not found.","stack":"","name":"Error"}`:
 * the call site had flattened the Error to `{ name, message }`, and pino's
 * serializer then dressed the plain object up as an `Object` with an empty
 * stack. The code and the stack were gone. Measured through real pino writing
 * a real packaged sidecar.log, as the installed app does.
 */

const loggerUrl = pathToFileURL(path.resolve("lib/observability/logger.ts")).href
const transcriptUrl = pathToFileURL(path.resolve("app/api/codevalanche-desktop/agent/_runtimeTranscript.ts")).href

async function logLines(script: string, extraArgs: readonly string[] = []) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-logged-error-"))
  try {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", ...extraArgs, "--input-type=module", "--eval", [
      `process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = ${JSON.stringify(userData)};`,
      'process.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH = "C:/Codevalanche/resources"; process.env.CODEVALANCHE_LOG_LEVEL = "info";',
      `const { createLogger, flushObservabilityLogs } = await import(${JSON.stringify(loggerUrl)}); const logger = createLogger("serializer.probe");`,
      script,
      "await flushObservabilityLogs();",
    ].join(" ")], { cwd: process.cwd(), encoding: "utf8", windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    const text = await fs.readFile(path.join(userData, "logs", "sidecar.log"), "utf8")
    return { text, lines: text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>) }
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
}

test("a plain error object keeps its message and code, and is not dressed up as an Object with an empty stack", async () => {
  const { lines } = await logLines([
    'logger.error({ error: { name: "Error", message: "Conversation not found.", code: "conversation_not_found" } }, "plain error");',
    'logger.error({ err: { message: "Model is not downloaded.", code: "model_missing" } }, "plain err");',
  ].join(" "))
  const plain = lines.find((line) => line.msg === "plain error")!.error
  assert.equal(plain.message, "Conversation not found.")
  assert.equal(plain.code, "conversation_not_found")
  assert.equal(plain.name, "Error")
  assert.notEqual(plain.type, "Object", "a plain object is not an error type")
  assert.equal("stack" in plain, false, "no stack was recorded, so none is invented")
  const err = lines.find((line) => line.msg === "plain err")!.err
  assert.equal(err.message, "Model is not downloaded.")
  assert.equal(err.code, "model_missing")
  assert.equal("stack" in err, false)
})

test("an Error subclass keeps its name, its code from the prototype, and its stack, even when the class name is minified", async () => {
  const { lines } = await logLines([
    // The shape of a bundled `CodevalancheKernelProtocolError`: the constructor
    // is minified to `u`, the name and the code live on the prototype.
    'const u = class extends Error {};',
    'Object.defineProperty(u.prototype, "name", { value: "CodevalancheKernelProtocolError" });',
    'Object.defineProperty(u.prototype, "code", { get() { return "request_timeout" } });',
    'logger.error({ error: new u("request_timeout: fsLockRelease") }, "subclass");',
    'logger.error({ error: Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }) }, "system");',
  ].join(" "))
  const subclass = lines.find((line) => line.msg === "subclass")!.error
  assert.equal(subclass.message, "request_timeout: fsLockRelease")
  assert.equal(subclass.name, "CodevalancheKernelProtocolError")
  assert.equal(subclass.code, "request_timeout")
  assert.match(subclass.stack, /CodevalancheKernelProtocolError: request_timeout: fsLockRelease/)
  const system = lines.find((line) => line.msg === "system")!.error
  assert.equal(system.code, "ENOENT")
  assert.equal(system.type, "Error")
  assert.match(system.stack, /^Error: ENOENT: no such file/)
})

test("the redaction rules still apply to a serialized error's fields", async () => {
  const { text, lines } = await logLines([
    'logger.error({ error: { message: "refused", token: "plain-object-secret-sentinel" } }, "plain secret");',
    'logger.error({ error: Object.assign(new Error("refused"), { apiKey: "error-secret-sentinel" }) }, "error secret");',
  ].join(" "))
  assert.equal(lines.find((line) => line.msg === "plain secret")!.error.token, "[redacted]")
  assert.equal(lines.find((line) => line.msg === "error secret")!.error.apiKey, "[redacted]")
  assert.doesNotMatch(text, /plain-object-secret-sentinel|error-secret-sentinel/)
})

test("a transcript persistence failure is logged with the error's own code and stack, not a flattened copy", async () => {
  const { lines } = await logLines([
    `const { logCodevalancheDesktopAgentConversationPersistenceFailure } = await import(${JSON.stringify(transcriptUrl)});`,
    'logCodevalancheDesktopAgentConversationPersistenceFailure({ runId: "run_probe", workspaceRoot: null, conversationId: "mobile_probe",',
    '  error: Object.assign(new Error("Conversation not found."), { code: "conversation_not_found" }) });',
  ].join(" "), ["--experimental-specifier-resolution=node", "--import", "./scripts/prepare-contained-fs-test-probe.mjs"])
  const line = lines.find((entry) => entry.msg === "codevalanche_desktop_agent_conversation_messages_persist_failed")!
  assert.equal(line.error.message, "Conversation not found.")
  assert.equal(line.error.code, "conversation_not_found")
  assert.match(line.error.stack, /^Error: Conversation not found\./)
})
