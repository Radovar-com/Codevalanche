/**
 * Wiring for the harness doubles: the launcher the product spawns, the local
 * model server the product admits the run against, and the ledger reader.
 *
 * WHY A LOCAL-SERVER ROUTE. The probes must not borrow anyone's Claude account
 * or API key, and the product refuses a subscription or BYOK run without one.
 * Its "local server" route (driver `openai-compatible-local`, harness
 * `claude-code`) needs no account: admission asks the configured server for its
 * model list and for a Messages-protocol refusal, then launches the same Claude
 * Code executor, argv builder, permission relay, stream collector and journal as
 * every other Claude route. The server below answers those two admission
 * questions and nothing else; the harness double never calls it.
 */
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const PROBE_LOCAL_DRIVER_ID = "openai-compatible-local"
export const PROBE_LOCAL_MODEL_ID = "probe-harness-model"
export const PROBE_HARNESS_ID = "claude-code"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const CLAUDE_CODE_DOUBLE_SCRIPT = path.join(HERE, "claude-code-double.mjs")

/**
 * Writes `claude.cmd` into the profile. A `.cmd` is how an npm-installed Claude
 * Code is launched on Windows, and the product has its own launcher rule for it
 * (`buildCodevalancheWindowsCliLauncherInvocation`).
 *
 * Since 2 Oct 2026 (H-L4-001) the product runs a `.cmd` only when it is a
 * recognised forwarding shim, so the native argv never passes through
 * `cmd.exe`. The double therefore uses the two-line form the product accepts
 * (`@echo off`, then `"<node.exe>" "<script.mjs>" %*`). The ledger path is
 * carried by a per-profile entry module instead of the wrapper's own argv.
 */
export function installClaudeCodeDouble({ profile, nodeExe }) {
  const launcher = path.join(profile.harness, "claude.cmd")
  const entry = path.join(profile.harness, "claude-double-entry.mjs")
  const ledgerPath = path.join(profile.harness, "harness-ledger.jsonl")
  fs.writeFileSync(entry, [
    `process.argv.splice(2, 0, "--probe-ledger", ${JSON.stringify(ledgerPath)})`,
    `await import(${JSON.stringify(pathToFileURL(CLAUDE_CODE_DOUBLE_SCRIPT).href)})`,
    "",
  ].join("\n"))
  fs.writeFileSync(launcher, `@echo off\r\n"${nodeExe}" "${entry}" %*\r\n`)
  fs.writeFileSync(ledgerPath, "")
  return { launcher, ledgerPath }
}

export function readHarnessLedger(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return []
  return fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/u).filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return { unparsed: line } }
  })
}

/** Answers the product's two local-server admission questions. */
export async function startLocalModelServerDouble(options = {}) {
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      requests.push({ at: new Date().toISOString(), method: request.method, url: request.url })
      const send = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
      }
      const url = request.url || ""
      if (request.method === "GET" && /\/v1\/models$/u.test(url)) {
        return send(200, { object: "list", data: [{ id: PROBE_LOCAL_MODEL_ID, object: "model", owned_by: "probe" }] })
      }
      if (request.method === "POST" && /\/v1\/messages$/u.test(url)) {
        // The admission probe sends `model: 42`; a Messages server refuses it
        // naming the model field, which is the product's proof of the protocol.
        return send(400, { type: "error", error: { type: "invalid_request_error", param: "model", message: "model: Input should be a valid string" } })
      }
      if (request.method === "POST" && /\/v1\/responses$/u.test(url)) {
        if (typeof options.responsesHandler === "function") {
          let body
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return send(400, { error: { type: "invalid_request_error", message: "invalid JSON" } }) }
          return options.responsesHandler(request, response, body)
        }
        return send(404, { error: { type: "not_found", message: "not served" } })
      }
      return send(404, { error: { type: "not_found", message: `probe local server does not serve ${url}` } })
    })
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  return {
    baseUrl,
    requests,
    async stop() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
