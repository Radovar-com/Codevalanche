#!/usr/bin/env node
// Local, explicitly invoked health check. Target URLs stay out of reports.
// Exit: 0 all configured targets healthy, 1 a target is down, 2 usage error, 3 nothing configured.
//
// Usage: node scripts/ci/codevalanche-external-health-check.mjs --out <dir> [--previous <status.json>] [--dry-run-alert]

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_PATH = fileURLToPath(import.meta.url)

export const TARGETS = Object.freeze([
  { id: "accounts", label: "Accounts", env: "CODEVALANCHE_HEALTH_ACCOUNTS_URL", expect: "ok" },
  { id: "relay", label: "Companion relay", env: "CODEVALANCHE_HEALTH_RELAY_URL", expect: "reachable" },
  { id: "feed", label: "Update feed", env: "CODEVALANCHE_HEALTH_FEED_URL", expect: "feed" },
  { id: "download", label: "Download page", env: "CODEVALANCHE_HEALTH_DOWNLOAD_URL", expect: "ok" },
])

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_ATTEMPTS = 2
const DEFAULT_REPEAT_HOURS = 6

function isHttpsUrl(value) {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash } catch { return false }
}

export function resolveTargets(env = process.env) {
  return TARGETS.map((target) => {
    const url = (env[target.env] ?? "").trim()
    if (url.length === 0) return { ...target, url: null, configError: null }
    if (!isHttpsUrl(url)) return { ...target, url, configError: "URL must be https" }
    return { ...target, url, configError: null }
  })
}

async function fetchOnce(fetchImpl, url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "codevalanche-external-health-check/1", "cache-control": "no-cache" },
    })
    const body = await response.text()
    return { status: response.status, contentType: response.headers?.get?.("content-type") ?? "", body }
  } finally {
    clearTimeout(timer)
  }
}

export function judge(target, response) {
  if (target.expect === "reachable") {
    return response.status < 500
      ? { healthy: true, detail: `HTTP ${response.status}` }
      : { healthy: false, detail: `HTTP ${response.status}` }
  }
  if (response.status < 200 || response.status >= 300) return { healthy: false, detail: `HTTP ${response.status}` }
  if (target.expect === "feed") {
    if (response.body.trim().length === 0) return { healthy: false, detail: "empty feed body" }
    const looksJson = /json/iu.test(response.contentType) || /\.json(?:$|\?)/iu.test(target.url ?? "")
    if (looksJson) {
      try { JSON.parse(response.body) } catch { return { healthy: false, detail: "feed is not valid JSON" } }
    }
  }
  return { healthy: true, detail: `HTTP ${response.status}` }
}

export async function checkTarget(target, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, attempts = DEFAULT_ATTEMPTS, now = () => Date.now() } = {}) {
  if (!target.url) return { id: target.id, label: target.label, state: "not_configured", detail: `set ${target.env}` }
  if (target.configError) return { id: target.id, label: target.label, state: "down", detail: target.configError }
  let last = { state: "down", detail: "not attempted" }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = now()
    try {
      const response = await fetchOnce(fetchImpl, target.url, timeoutMs)
      const verdict = judge(target, response)
      last = { state: verdict.healthy ? "up" : "down", detail: verdict.detail, latencyMs: now() - started, attempts: attempt }
      if (verdict.healthy) break
    } catch (error) {
      const reason = error?.name === "AbortError" ? `timeout after ${timeoutMs} ms` : "network error"
      last = { state: "down", detail: reason, latencyMs: now() - started, attempts: attempt }
    }
  }
  return { id: target.id, label: target.label, ...last }
}

export async function runHealthCheck({ env = process.env, fetchImpl = fetch, now = () => Date.now(), timeoutMs, attempts } = {}) {
  const targets = resolveTargets(env)
  const results = []
  for (const target of targets) results.push(await checkTarget(target, { fetchImpl, now, timeoutMs, attempts }))
  const down = results.filter((result) => result.state === "down")
  const measured = results.filter((result) => result.state !== "not_configured")
  return {
    schema: "codevalanche.external-health@1",
    checkedAt: new Date(now()).toISOString(),
    overall: measured.length === 0 ? "not_configured" : down.length === 0 ? "operational" : "degraded",
    results,
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
}

export function renderStatusPage(report) {
  const rows = report.results.map((result) => {
    const badge = result.state === "up" ? "Operational" : result.state === "down" ? "Down" : "Not configured"
    const latency = typeof result.latencyMs === "number" ? `${result.latencyMs} ms` : ""
    return `<tr class="${escapeHtml(result.state)}"><th scope="row">${escapeHtml(result.label)}</th><td><span class="badge">${badge}</span></td><td>${escapeHtml(result.detail)}</td><td>${escapeHtml(latency)}</td></tr>`
  }).join("\n")
  const unconfigured = report.results.filter((result) => result.state === "not_configured").length
  const headline = report.overall === "not_configured"
    ? "Nothing is being checked yet"
    : report.overall === "degraded"
      ? "Some systems are down"
      : unconfigured === 0 ? "All systems operational" : `All checked systems operational (${unconfigured} not configured)`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codevalanche status</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --fg: #111111; --muted: #555555; --up: #0a7a35; --down: #b3261e; --off: #6b6b6b; --line: #dddddd; }
@media (prefers-color-scheme: dark) { :root { --bg: #111111; --fg: #f2f2f2; --muted: #b0b0b0; --up: #5fd38b; --down: #ff8a80; --off: #a0a0a0; --line: #333333; } }
body { margin: 0; padding: 16px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 760px; margin: 0 auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--line); }
.badge { font-weight: 600; }
tr.up .badge { color: var(--up); } tr.down .badge { color: var(--down); } tr.not_configured .badge { color: var(--off); }
p.meta { color: var(--muted); }
</style>
</head>
<body>
<main>
<h1>${headline}</h1>
<p class="meta">Checked ${escapeHtml(report.checkedAt)} from outside the product.</p>
<table>
<thead><tr><th scope="col">Service</th><th scope="col">Status</th><th scope="col">Detail</th><th scope="col">Latency</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</main>
</body>
</html>
`
}

export function alertConfig(env = process.env) {
  const url = (env.CODEVALANCHE_HEALTH_ALERT_EMAIL_API_URL ?? "").trim()
  const token = (env.CODEVALANCHE_HEALTH_ALERT_EMAIL_API_TOKEN ?? "").trim()
  const to = (env.CODEVALANCHE_HEALTH_ALERT_EMAIL_TO ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)
  const from = (env.CODEVALANCHE_HEALTH_ALERT_EMAIL_FROM ?? "").trim()
  if (!url || !token || to.length === 0 || !from) return null
  if (!isHttpsUrl(url)) return null
  return { url, token, to, from }
}

function downIdsOf(report) {
  return (report?.results ?? []).filter((result) => result.state === "down").map((result) => result.id).sort()
}

export function readPreviousReport(file) {
  if (!file) return null
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))
    return value && value.schema === "codevalanche.external-health@1" && Array.isArray(value.results) ? value : null
  } catch {
    return null
  }
}

/** Whether this run emails, from this report and the previous run's (null on a first run).
 * kind: "outage" | "changed" | "reminder" | "recovered" | null (no email). */
export function decideAlert(report, previous, { now = Date.now(), repeatMs = DEFAULT_REPEAT_HOURS * 3_600_000 } = {}) {
  const down = downIdsOf(report)
  const lastAlert = previous?.alert ?? null
  const alertedIds = Array.isArray(lastAlert?.downIds) ? [...lastAlert.downIds].sort() : downIdsOf(previous)
  const lastSentMs = Date.parse(lastAlert?.lastSentAt ?? "")
  if (down.length === 0) {
    return alertedIds.length > 0 ? { kind: "recovered", downIds: [] } : { kind: null, downIds: [] }
  }
  if (!previous || alertedIds.length === 0) return { kind: "outage", downIds: down }
  if (alertedIds.join("|") !== down.join("|")) return { kind: "changed", downIds: down }
  if (!Number.isFinite(lastSentMs) || now - lastSentMs >= repeatMs) return { kind: "reminder", downIds: down }
  return { kind: null, downIds: down }
}

export function buildAlertMessage(report, config, kind = "outage") {
  if (kind === "recovered") {
    return {
      from: config.from,
      to: config.to,
      subject: "Codevalanche: all checked services recovered",
      text: `External health check at ${report.checkedAt}: every configured service answers again.\n`,
      html: renderStatusPage(report),
    }
  }
  const down = report.results.filter((result) => result.state === "down")
  const lines = down.map((result) => `- ${result.label}: ${result.detail}`)
  const prefix = kind === "reminder" ? "still down: " : ""
  return {
    from: config.from,
    to: config.to,
    subject: `Codevalanche: ${prefix}${down.length} service(s) down (${down.map((result) => result.label).join(", ")})`,
    text: `External health check at ${report.checkedAt} found:\n${lines.join("\n")}\n`,
    html: renderStatusPage(report),
  }
}

export async function sendAlert(report, config, { fetchImpl = fetch, kind = "outage" } = {}) {
  const response = await fetchImpl(config.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.token}` },
    body: JSON.stringify(buildAlertMessage(report, config, kind)),
  })
  return { ok: response.status >= 200 && response.status < 300, status: response.status }
}

export async function main(argv = process.argv.slice(2), { env = process.env, fetchImpl = fetch, stdout = process.stdout, stderr = process.stderr, now = () => Date.now() } = {}) {
  let out = null
  let previousFile = null
  let dryRunAlert = false
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--out" && argv[index + 1]) { out = path.resolve(argv[index + 1]); index += 1 }
    else if (argv[index] === "--previous" && argv[index + 1]) { previousFile = path.resolve(argv[index + 1]); index += 1 }
    else if (argv[index] === "--dry-run-alert") dryRunAlert = true
    else { stderr.write(`codevalanche-external-health-check: unknown argument ${argv[index]}\n`); return 2 }
  }
  if (!out) { stderr.write("codevalanche-external-health-check: --out <dir> is required\n"); return 2 }

  const previous = readPreviousReport(previousFile)
  const report = await runHealthCheck({ env, fetchImpl, now })
  const repeatHours = Number(env.CODEVALANCHE_HEALTH_ALERT_REPEAT_HOURS)
  const repeatMs = (Number.isFinite(repeatHours) && repeatHours > 0 ? repeatHours : DEFAULT_REPEAT_HOURS) * 3_600_000
  const decision = decideAlert(report, previous, { now: now(), repeatMs })
  // Until an email actually leaves, the previous alert state is what the next run compares with.
  report.alert = {
    lastSentAt: previous?.alert?.lastSentAt ?? null,
    downIds: Array.isArray(previous?.alert?.downIds) ? previous.alert.downIds : [],
  }

  for (const result of report.results) stdout.write(`${result.state.padEnd(14)} ${result.label}: ${result.detail}\n`)

  const config = report.overall === "not_configured" ? null : alertConfig(env)
  if (decision.kind) {
    if (!config) {
      if (decision.kind !== "recovered") stdout.write("alert: email is not configured (set the CODEVALANCHE_HEALTH_ALERT_EMAIL_* secrets); the failed run itself is the alert\n")
    } else if (dryRunAlert) {
      stdout.write(`alert: dry run, would email (${decision.kind}) ${config.to.length} recipient(s)\n`)
    } else {
      try {
        const sent = await sendAlert(report, config, { fetchImpl, kind: decision.kind })
        stdout.write(`alert: ${decision.kind} email, API answered HTTP ${sent.status}\n`)
        if (sent.ok) report.alert = { lastSentAt: new Date(now()).toISOString(), downIds: decision.downIds }
        else stderr.write("alert: the email API refused the message\n")
      } catch (error) {
        stderr.write("alert: email API unreachable\n")
      }
    }
  } else if (report.overall === "degraded") {
    stdout.write(`alert: same outage already emailed at ${report.alert.lastSentAt}; next reminder after the repeat window\n`)
  }

  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, "status.json"), `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(path.join(out, "index.html"), renderStatusPage(report))

  if (report.overall === "not_configured") {
    stderr.write(`nothing is checked: set at least one of ${TARGETS.map((target) => target.env).join(", ")}\n`)
    return 3
  }
  return report.overall === "operational" ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main().then((code) => { process.exitCode = code })
}
