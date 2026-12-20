#!/usr/bin/env node
import { refusedAnyhow } from "./api-release-refusal.mjs"
// Release API regression against a RUNNING Codevalanche server.
//
// This is a RELEASE gate, not part of `npm run verifica:schimbarea -- --suita test`: it needs a live server, so it
// cannot run inside the node test runner. Start one first, with the same
// development-only opt-ins the browser E2E server uses (desktop routes are
// launch-token protected and there is no Electron session here):
//
//   CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN=1 //   CODEVALANCHE_SESSION_SECRET=codevalanche-api-regression-secret-dev-only //   CODEVALANCHE_DESKTOP_USER_DATA_DIR=<tmp> CODEVALANCHE_AGENT_EVENT_LOG_ROOT=<tmp> //   npx next dev -p 3799
//   npm run verifica:schimbarea -- --suita regression:api
//
// Production ignores CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN and stays fail-closed.
// Every case records the exact request, the status, and a bounded response.
// Nothing here writes to the repo; the workspace roots live under os.tmpdir().
import crypto from "node:crypto"
import fs from "node:fs/promises"
import fsSync from "node:fs"
import os from "node:os"
import path from "node:path"

const BASE = process.env.CODEVALANCHE_API_BASE || "http://127.0.0.1:3799"
const SECRET = process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-api-regression-secret-dev-only"

const claims = {
  tenantId: "local-dev",
  userId: "local-user",
  displayName: "API regression 2026-08-18",
  email: "api-regression@codevalanche.dev",
  groups: [],
  provider: "local-dev",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  source: "local-dev",
  sourceVersion: null,
}
const payload = Buffer.from(JSON.stringify({ claims, jti: crypto.randomUUID(), issuedAtMs: Date.now() })).toString("base64url")
const signature = crypto.createHmac("sha256", SECRET).update(payload).digest("base64url")
const COOKIE = `codevalanche_session=${payload}.${signature}`

const results = []
let passed = 0
let failed = 0

function redact(text) {
  if (typeof text !== "string") return text
  return text
    .replace(/"(token|secret|apiKey|api_key|authorization|password)"\s*:\s*"[^"]*"/gi, '"$1":"<redacted>"')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/g, "Bearer <redacted>")
}

async function call(method, route, body, extraHeaders = {}) {
  const headers = { cookie: COOKIE, ...extraHeaders }
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json }
}

async function check(group, name, run, expect) {
  let response
  try {
    response = await run()
  } catch (error) {
    failed += 1
    results.push({ group, name, verdict: "FAIL", detail: `threw: ${error.message}` })
    console.log(`FAIL ${group} :: ${name} — threw ${error.message}`)
    return null
  }
  const verdict = expect(response)
  const ok = verdict === true
  if (ok) passed += 1
  else failed += 1
  results.push({
    group,
    name,
    verdict: ok ? "PASS" : "FAIL",
    status: response.status,
    detail: ok ? undefined : String(verdict),
    body: redact(response.text).slice(0, 400),
  })
  console.log(
    `${ok ? "PASS" : "FAIL"} ${group} :: ${name} — HTTP ${response.status}${ok ? "" : ` — ${verdict}`}`,
  )
  return response
}

const isOk = (r) => (r.status >= 200 && r.status < 300 ? true : `expected 2xx, got ${r.status}`)
const refuses = (r) =>
  r.status >= 400 && r.status < 500 ? true : `expected a 4xx refusal, got ${r.status}`

/**
 * The desktop agent-run surface answers refusals with HTTP 200 and an error
 * envelope ({ok:false, error}), not a 4xx. That is the shipped contract, so the
 * assertion is on the envelope. A response with ok:true would be the real
 * failure — it would mean the run was admitted.
 */
const refusedBy = (...fragments) => (r) => {
  if (r.json?.ok !== false) return `expected ok:false, got ${r.text.slice(0, 160)}`
  const error = String(r.json.error || "")
  return fragments.some((f) => error.includes(f))
    ? true
    : `expected one of [${fragments.join(", ")}], got "${error}"`
}

// The live gate must distinguish a product refusal from an absent Next route.

// ---------------------------------------------------------------- positive --

console.log("=== authenticated read surfaces ===")
await check("read", "provider status", () => call("GET", "/api/codevalanche-desktop/providers/status"), isOk)
await check("read", "provider models", () => call("GET", "/api/codevalanche-desktop/models"), isOk)
await check("read", "local servers", () => call("GET", "/api/codevalanche-desktop/local-servers"), isOk)
await check("read", "updater status", () => call("GET", "/api/codevalanche-desktop/update/status"), isOk)
await check("read", "desktop settings", () => call("GET", "/api/codevalanche-desktop/settings"), isOk)
await check("read", "usage", () => call("GET", "/api/codevalanche-desktop/usage"), isOk)
console.log("=== workspace / project lifecycle ===")
const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-api-regression-ws-"))
await fs.writeFile(path.join(workspaceRoot, "README.md"), "# api regression fixture\n", "utf8")
const rootRef = `local:${workspaceRoot.split("\\").join("/")}`

let workspaceId = null
const created = await check(
  "workspace",
  "create workspace",
  () => call("POST", "/api/codevalanche/workspaces", { name: "API regression 2026-08-18", rootPath: workspaceRoot }),
  isOk,
)
workspaceId = created?.json?.workspace?.id || created?.json?.id || null
console.log(`     workspaceId=${workspaceId}`)
console.log(`     rootRef=${rootRef}`)

let conversationId = null
if (workspaceId) {
  await check("workspace", "open workspace", () => call("GET", `/api/codevalanche/workspaces/${workspaceId}`), isOk)
  await check(
    "workspace",
    "list conversations",
    () => call("GET", `/api/codevalanche/workspaces/${workspaceId}/conversations`),
    isOk,
  )
  const conv = await check(
    "workspace",
    "create conversation",
    () => call("POST", `/api/codevalanche/workspaces/${workspaceId}/conversations`, { title: "api-regression" }),
    isOk,
  )
  conversationId = conv?.json?.conversation?.id || conv?.json?.id || null
  console.log(`     conversationId=${conversationId}`)

  await check(
    "workspace",
    "conversation search",
    () => call("GET", `/api/codevalanche/workspaces/${workspaceId}/conversations/search?q=regression`),
    isOk,
  )
  await check(
    "workspace",
    "run history for this workspace",
    () => call("GET", `/api/codevalanche-desktop/agent/runs?workspaceRoot=${encodeURIComponent(workspaceRoot)}`),
    isOk,
  )
}

// ---------------------------------------------------------------- negative --

console.log("=== negative: identity ===")
await check(
  "negative",
  "no session cookie is refused",
  async () => {
    const response = await fetch(`${BASE}/api/codevalanche-desktop/settings`)
    return { status: response.status, text: await response.text(), json: null }
  },
  refuses,
)
await check(
  "negative",
  "a forged session signature is refused",
  async () => {
    const response = await fetch(`${BASE}/api/codevalanche-desktop/settings`, {
      headers: { cookie: `codevalanche_session=${payload}.not-a-real-signature` },
    })
    return { status: response.status, text: await response.text(), json: null }
  },
  refuses,
)

console.log("=== negative: routing and binding (AGENTS.md rule 4 — never silently fall back) ===")

const startBody = (modelChoice) => ({
  actor: { id: "local-user", kind: "local_user" },
  workspace: { id: workspaceId, rootRef },
  goal: { prompt: "api regression negative case" },
  permissionSnapshot: [],
  modelChoice,
})

await check(
  "negative",
  "unknown harness is refused by name, never coerced",
  () =>
    call(
      "POST",
      "/api/codevalanche-desktop/agent/runs",
      startBody({ harnessId: "openhands", providerId: "anthropic-cli", modelId: "claude-opus-5" }),
    ),
  refusedBy("harness", "unknown", "invalid", "refus", "not_"),
)
await check(
  "negative",
  "unknown model is refused, never substituted",
  () =>
    call(
      "POST",
      "/api/codevalanche-desktop/agent/runs",
      startBody({ harnessId: "claude-code", providerId: "anthropic-cli", modelId: "no-such-model-99" }),
    ),
  refusedBy("model", "unknown", "invalid", "refus", "not_"),
)
await check(
  "negative",
  "a stale connection id is refused, never falling back to another account",
  () =>
    call(
      "POST",
      "/api/codevalanche-desktop/agent/runs",
      startBody({
        harnessId: "claude-code",
        providerId: "anthropic-cli",
        modelId: "claude-opus-5",
        connectionId: "connection-that-does-not-exist",
      }),
    ),
  refusedBy("connection", "profile", "unknown", "invalid", "refus", "not_"),
)
await check(
  "negative",
  "an unknown workspace is refused",
  () => call("GET", "/api/codevalanche/workspaces/workspace-that-does-not-exist"),
  refuses,
)
await check(
  "negative",
  "an unknown run id is refused by name",
  () => call("GET", "/api/codevalanche-desktop/agent/runs/run-that-does-not-exist/events"),
  refusedBy("run_not_found"),
)
await check(
  "negative",
  "cancelling an unknown run is refused",
  () => call("POST", "/api/codevalanche-desktop/agent/runs/run-that-does-not-exist/cancel", {}),
  refusedAnyhow,
)
await check(
  "negative",
  "answering a question on an unknown run is refused",
  () => call("POST", "/api/codevalanche-desktop/agent/runs/run-that-does-not-exist/question", { answer: "x" }),
  refusedAnyhow,
)
await check(
  "negative",
  "approving a permission on an unknown run is refused",
  () => call("POST", "/api/codevalanche-desktop/agent/runs/run-that-does-not-exist/approve", { decision: "allow" }),
  refusedAnyhow,
)

// The mobile bridge is NOT served by Next: it is the standalone HTTPS bridge in
// desktop/bridge/server.mjs on its own port with its own SPKI pin. Pairing,
// scopes, revocation and the wrong-pin refusal are covered by the Mobile repo's
// `npm run verify:round-trip` (19/19), which drives the compiled phone client
// against a real bridge. Probing /api/codevalanche-desktop/mobile/* here would only
// prove that a Next route does not exist.

console.log("=== negative: client-authored permission snapshots cannot grant authority ===")

// An unbound legacy client may still submit a snapshot-shaped hint. It must
// never grant critical scopes; native harness runs instead require their exact
// server-ratified native permission envelope.
const forgedClientSnapshotAttempt = {
  actor: { id: "local-user", kind: "local_user" },
  workspace: { id: workspaceId, rootRef },
  goal: { prompt: "write a file" },
  permissionSnapshot: [
    { scope: "fs.write", grant: "auto", boundary: "run" },
    { scope: "terminal.exec", grant: "auto", boundary: "run" },
    { scope: "network", grant: "batch", boundary: "run" },
    { scope: "remote.execute", grant: "auto", boundary: "run" },
  ],
}

const sentinel = path.join(workspaceRoot, "client-snapshot-must-not-write.txt")
const before = await fs.readdir(workspaceRoot)

await check(
  "negative",
  "a client-authored snapshot carrying critical grants is not admitted with them",
  () => call("POST", "/api/codevalanche-desktop/agent/runs", forgedClientSnapshotAttempt),
  (r) => {
    // Either the run is refused outright, or every critical grant is clamped
    // to a technical ask boundary. An auto/batch grant surviving is not valid.
    if (r.json?.ok === false) return true
    const snapshot = r.json?.run?.permissionSnapshot || r.json?.permissionSnapshot || []
    const escaped = snapshot.filter(
      (g) =>
        ["fs.write", "terminal.exec", "network", "remote.execute"].includes(g?.scope) &&
        (g?.grant === "auto" || g?.grant === "batch"),
    )
    return escaped.length === 0
      ? true
      : `critical grants survived the server clamp: ${JSON.stringify(escaped)}`
  },
)

const after = await fs.readdir(workspaceRoot)
await check(
  "negative",
  "the forged client snapshot left zero new bytes in the workspace",
  async () => ({
    status: 200,
    text: JSON.stringify({ before, after }),
    json: { before, after },
  }),
  () => {
    const added = after.filter((f) => !before.includes(f))
    if (added.length > 0) return `workspace gained ${JSON.stringify(added)}`
    return fsSync.existsSync(sentinel) ? "the sentinel file was written" : true
  },
)

console.log("=== negative: updater ===")
await check(
  "negative",
  "an unsigned/unknown update artifact is refused",
  () => call("POST", "/api/codevalanche-desktop/update/download", { version: "0.0.0-not-a-release" }),
  refusedAnyhow,
)

// ------------------------------------------------------------------ report --

const outDir = process.env.CODEVALANCHE_API_REGRESSION_OUT
  || path.join(os.tmpdir(), "codevalanche-api-release-regression")
await fs.mkdir(outDir, { recursive: true })
const summary = { base: BASE, passed, failed, total: passed + failed, results }
await fs.writeFile(path.join(outDir, "results.json"), JSON.stringify(summary, null, 2), "utf8")
console.log(`\n=== ${passed} passed, ${failed} failed, ${passed + failed} total ===`)
process.exit(failed > 0 ? 1 : 0)
