// Rehearsal HTTP acceptance probe for renderer routes served through Tauri's
// loopback proxy. Disk presence alone did not catch the 0.2.0 defect: `public/`
// existed in the installed payload, but one directory above Next's cwd, so the
// Studio document rendered while every titlebar/About/Appearance asset 404'd.

import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const DEFAULT_TIMEOUT_MS = 5_000
const RENDERER_ROUTES = Object.freeze([
  { path: "/codevalanche-favicon.svg", contentType: "image/svg+xml" },
  { path: "/codevalanche-logo-light.svg", contentType: "image/svg+xml" },
  { path: "/codevalanche-logo.svg", contentType: "image/svg+xml" },
  { path: "/codevalanche-mark.svg", contentType: "image/svg+xml" },
  { path: "/codevalanche-studio-icon-32.png", contentType: "image/png" },
  { path: "/codevalanche-studio-icon-180.png", contentType: "image/png" },
  { path: "/codevalanche-studio-icon-192.png", contentType: "image/png" },
  { path: "/codevalanche-studio-icon-512.png", contentType: "image/png" },
  { path: "/codevalanche-voice-capture-worklet.js", contentType: "javascript" },
  { path: "/app-icons/codevalanche-app-icon-default.svg", contentType: "image/svg+xml" },
  { path: "/app-icons/codevalanche-app-icon-light.svg", contentType: "image/svg+xml" },
  { path: "/app-icons/codevalanche-app-icon-midnight.svg", contentType: "image/svg+xml" },
])

export async function probeCodevalancheDesktopTauriRenderer(input = {}) {
  const origin = normalizeLoopbackOrigin(input.origin)
  const timeoutMs = normalizeTimeout(input.timeoutMs)
  const studio = await requestRoute(origin, "/studio", timeoutMs)
  const assets = []
  const failures = []

  if (studio.status !== 200) failures.push(`studio_http_status:${studio.status}`)
  else if (!studio.contentType.includes("text/html")) {
    failures.push(`studio_content_type:${studio.contentType || "missing"}`)
  }
  if (studio.bytes === 0) failures.push("studio_body_empty")

  for (const route of RENDERER_ROUTES) {
    const result = await requestRoute(origin, route.path, timeoutMs)
    assets.push(result)
    if (result.status !== 200) {
      failures.push(`renderer_asset_http_status:${route.path}:${result.status}`)
      continue
    }
    if (!result.contentType.includes(route.contentType)) {
      failures.push(`renderer_asset_content_type:${route.path}:${result.contentType || "missing"}`)
    }
    if (result.bytes === 0) failures.push(`renderer_asset_body_empty:${route.path}`)
  }

  return {
    ok: failures.length === 0,
    schema: "codevalanche.desktop.tauri-renderer-http-probe@1",
    generatedAt: new Date().toISOString(),
    origin,
    studio,
    assets,
    failures,
  }
}

async function requestRoute(origin, pathname, timeoutMs) {
  try {
    const response = await fetch(new URL(pathname, `${origin}/`), {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    const bytes = Buffer.from(await response.arrayBuffer()).length
    return {
      path: pathname,
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      bytes,
    }
  } catch (error) {
    return {
      path: pathname,
      status: 0,
      contentType: "",
      bytes: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function normalizeLoopbackOrigin(value) {
  let parsed
  try {
    parsed = new URL(String(value || ""))
  } catch {
    throw new Error("tauri_renderer_probe_origin_invalid")
  }
  const hostname = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== "http:"
    || !["127.0.0.1", "localhost", "[::1]"].includes(hostname)
    || parsed.username
    || parsed.password
    || parsed.pathname !== "/"
    || parsed.search
    || parsed.hash
  ) throw new Error("tauri_renderer_probe_origin_must_be_loopback_http")
  return parsed.origin
}

function normalizeTimeout(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS
  const timeout = Number(value)
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 30_000) {
    throw new Error("tauri_renderer_probe_timeout_invalid")
  }
  return timeout
}

function parseArgs(argv) {
  const parsed = {}
  const allowed = new Set(["origin", "timeout-ms", "receipt"])
  const seen = new Set()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`tauri_renderer_probe_argument_invalid:${token}`)
    const name = token.slice(2)
    if (!allowed.has(name)) throw new Error(`tauri_renderer_probe_argument_unknown:${name}`)
    if (seen.has(name)) throw new Error(`tauri_renderer_probe_argument_duplicate:${name}`)
    seen.add(name)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) throw new Error(`tauri_renderer_probe_argument_missing:${name}`)
    parsed[name] = next
    index += 1
  }
  return parsed
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2))
  const report = await probeCodevalancheDesktopTauriRenderer({
    origin: args.origin,
    timeoutMs: args["timeout-ms"],
  })
  if (args.receipt) {
    const receiptPath = path.resolve(args.receipt)
    mkdirSync(path.dirname(receiptPath), { recursive: true })
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  }
  console.log(JSON.stringify(report))
  if (!report.ok) process.exitCode = 1
}

export const CODEVALANCHE_DESKTOP_TAURI_RENDERER_ROUTES = RENDERER_ROUTES

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await runCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
