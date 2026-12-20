import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

import {
  redactSecretValuesInText,
  redactSecretsDeep,
  summarizeProviderErrorBody,
} from "../../lib/observability/secretValueRedaction.ts"
import { invokeAnthropic } from "../../lib/ai/providers/anthropicRuntime.ts"

// CV-023 (security audit, 17 Oct 2026): no provider key in a URL, no raw
// provider body in a thrown message, and log redaction that is recursive and
// value-aware. Canaries are synthetic, never real credentials.

const GOOGLE = `AIza${"A".repeat(35)}`
const OPENAI = `sk-proj-${"b".repeat(40)}`
const ANTHROPIC = `sk-ant-api03-${"c".repeat(40)}`
const GITHUB = `ghp_${"d".repeat(36)}`
const GITHUB_PAT = `github_pat_${"e".repeat(40)}`
const BEARER = `Bearer ${"f".repeat(32)}`
const CANARIES = [GOOGLE, OPENAI, ANTHROPIC, GITHUB, GITHUB_PAT, "f".repeat(32)]

const ROOT = path.resolve(import.meta.dirname, "../..")

test("CV-023: value patterns redact Google, OpenAI, Anthropic, GitHub and Bearer secrets, and leave plain text alone", () => {
  const text = `g=${GOOGLE} o=${OPENAI} a=${ANTHROPIC} h=${GITHUB} p=${GITHUB_PAT} auth=${BEARER} url=https://x.test/v1?key=SECRETVALUE&alt=json`
  const out = redactSecretValuesInText(text)
  for (const canary of [...CANARIES, "SECRETVALUE"]) assert.ok(!out.includes(canary), `${canary.slice(0, 8)} survived`)
  assert.match(out, /auth=\[redacted\]/u)
  assert.match(out, /\?key=\[redacted\]&alt=json/u)
  const plain = "The task-runner asked for a risk-assessment; tokens used: 412."
  assert.equal(redactSecretValuesInText(plain), plain)
})

test("CV-023: deep redaction censors secret keys at any depth and keeps Errors and shapes intact", () => {
  const error = new Error("kept")
  const out = redactSecretsDeep({
    level1: { level2: { level3: { apiKey: "k", Authorization: "a", password: "p", note: `hdr ${BEARER}` } } },
    list: [{ token: "t" }, OPENAI],
    tokens: 42,
    err: error,
  }) as Record<string, any>
  assert.equal(out.level1.level2.level3.apiKey, "[redacted]")
  assert.equal(out.level1.level2.level3.Authorization, "[redacted]")
  assert.equal(out.level1.level2.level3.password, "[redacted]")
  assert.equal(out.level1.level2.level3.note, "hdr Bearer [redacted]")
  assert.equal(out.list[0].token, "[redacted]")
  assert.equal(out.list[1], "[redacted]")
  assert.equal(out.tokens, 42, "a count named `tokens` is not a secret")
  assert.equal(out.err, error, "an Error is left for its serializer")
})

test("CV-023: a provider error summary is bounded, redacted, and keeps the classifiable type/code/message", () => {
  const body = JSON.stringify({ error: { type: "invalid_request_error", code: "insufficient_quota", message: `You sent ${OPENAI} and the prompt was: ${"secret prompt ".repeat(100)}` }, echo: { prompt: "PROMPT-CANARY" } })
  const summary = summarizeProviderErrorBody(body)
  assert.ok(summary.length <= 301)
  assert.match(summary, /type=invalid_request_error/u)
  assert.match(summary, /code=insufficient_quota/u)
  assert.ok(!summary.includes(OPENAI))
  assert.ok(!summary.includes("PROMPT-CANARY"), "fields outside error.type/code/message never travel")
  const html = summarizeProviderErrorBody(`<html>${"x".repeat(5000)} ${GOOGLE}</html>`)
  assert.ok(html.length <= 301)
  assert.ok(!html.includes(GOOGLE))
  assert.equal(summarizeProviderErrorBody(""), "(no readable error body)")
})

test("CV-023: an Anthropic HTTP failure throws a summary, never the raw body", async () => {
  const rawBody = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: `retry later ${ANTHROPIC}` }, request: { prompt: "PROMPT-CANARY" } })
  const outboundFetch = async () => new Response(rawBody, { status: 529, headers: { "content-type": "application/json" } })
  await assert.rejects(
    invokeAnthropic(
      { modelId: "anthropic:claude-3-5-haiku-latest", maxOutputTokens: 1024, prompt: "hi" },
      { baseUrl: "https://api.anthropic.com/v1/messages", apiKey: "anthropic-test-key" },
      {},
      { outboundFetch: outboundFetch as never },
    ),
    (error: Error) => {
      assert.match(error.message, /Anthropic request failed with status 529/u)
      assert.match(error.message, /overloaded_error/u, "the classifiable type survives")
      assert.ok(!error.message.includes(ANTHROPIC), "the key-shaped value is redacted")
      assert.ok(!error.message.includes("PROMPT-CANARY"), "the raw body is not embedded")
      return true
    },
  )
})
test("CV-023: the packaged sidecar log redacts nested secret keys, secret-shaped values and message text", async () => {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-cv023-log-"))
  try {
    const loggerUrl = pathToFileURL(path.join(ROOT, "lib/observability/logger.ts")).href
    const script = [
      `process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = ${JSON.stringify(userData)};`,
      'process.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH = "C:/Codevalanche/resources"; process.env.CODEVALANCHE_LOG_LEVEL = "info";',
      `const { createLogger, flushObservabilityLogs } = await import(${JSON.stringify(loggerUrl)}); const logger = createLogger("cv023.probe");`,
      `logger.info({ request: { headers: { config: { apiKey: "NESTED-KEY-CANARY" } } }, url: "https://g.test/v1?key=${GOOGLE}" }, "nested");`,
      `logger.warn("message carries ${OPENAI}");`,
      `logger.error({ err: new Error("provider said ${BEARER}") }, "error");`,
      `logger.info({ ok: true, tokens: 7 }, "plain");`,
      "await flushObservabilityLogs();",
    ].join(" ")
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], { cwd: ROOT, encoding: "utf8", windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    const text = await fs.readFile(path.join(userData, "logs", "sidecar.log"), "utf8")
    const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>)
    for (const canary of ["NESTED-KEY-CANARY", GOOGLE, OPENAI, "f".repeat(32)]) assert.ok(!text.includes(canary), `${canary.slice(0, 10)} reached sidecar.log`)
    assert.equal(lines.find((line) => line.msg === "nested")!.request.headers.config.apiKey, "[redacted]")
    assert.match(lines.find((line) => line.msg === "error")!.err.message, /Bearer \[redacted\]/u)
    assert.equal(lines.find((line) => line.msg === "plain")!.tokens, 7)
  } finally {
    await fs.rm(userData, { recursive: true, force: true })
  }
})
