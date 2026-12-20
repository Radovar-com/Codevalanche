/**
 * Astra 102, step 1: every API route of the app, what it reaches, and whether
 * it needs a Node process to exist at all.
 *
 *   node scripts/astra102/inventory-routes.mjs [out.json]
 *
 * For each `app/api/**\/route.ts` it walks the static import closure inside the
 * repository (relative and `@/` imports, `.ts/.tsx/.mts/.js` resolution) and
 * records which Node built-ins and native packages that closure touches. A
 * route "needs Node" when its closure spawns processes (child_process, the PTY
 * package), loads a native addon, or runs the Next request/response runtime in
 * a way a static file cannot (cookies, streaming). The classification is a
 * reading aid for the migration estimate, not a proof: dynamic `import()` with
 * a computed specifier is invisible to it and is counted separately.
 */
import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const extensions = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"]
const SPAWN = new Set(["child_process", "node-pty", "@lydell/node-pty"])
const NATIVE_PACKAGES = /^(onnxruntime-node|sharp|better-sqlite3|keytar|@napi-rs\/|node-llama-cpp)/

function resolveImport(from, specifier) {
  let base
  if (specifier.startsWith("@/")) base = path.join(root, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier)
  else return null
  for (const extension of extensions) {
    const candidate = base + extension
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

const importPattern = /(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g
const typeOnly = /^\s*(?:import|export)\s+type\s/
const parsed = new Map()

function parse(file) {
  if (parsed.has(file)) return parsed.get(file)
  const source = fs.readFileSync(file, "utf8"), local = [], external = new Set()
  let computedDynamic = 0
  for (const line of source.split("\n")) {
    if (typeOnly.test(line)) continue
    for (const match of line.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? match[3]
      const resolved = resolveImport(file, specifier)
      if (resolved) local.push(resolved)
      else if (!specifier.startsWith(".") && !specifier.startsWith("@/")) external.add(specifier.replace(/^node:/, "").split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"))
    }
    if (/import\(\s*[^"'\s)]/.test(line)) computedDynamic++
  }
  const value = { local, external, computedDynamic, lines: source.split("\n").length, usesCookies: /cookies\(\)|\.cookies\./.test(source), streams: /ReadableStream|text\/event-stream/.test(source) }
  parsed.set(file, value)
  return value
}

function closure(entry) {
  const seen = new Set([entry]), queue = [entry], external = new Set()
  let computedDynamic = 0, lines = 0, usesCookies = false, streams = false
  while (queue.length) {
    const info = parse(queue.pop())
    lines += info.lines; computedDynamic += info.computedDynamic
    usesCookies ||= info.usesCookies; streams ||= info.streams
    for (const name of info.external) external.add(name)
    for (const next of info.local) if (!seen.has(next)) { seen.add(next); queue.push(next) }
  }
  return { files: seen.size, lines, external: [...external].sort(), computedDynamic, usesCookies, streams }
}

function routeFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...routeFiles(full))
    else if (entry.name === "route.ts") out.push(full)
  }
  return out
}

/** The family a route belongs to, for the grouped table. */
export function routeGroup(route) {
  const parts = route.split("/").filter(Boolean)
  if (parts[1] === "codevalanche" && parts[2] === "workspaces") return parts.length <= 4 ? "workspaces" : `workspaces/${parts[4]}`
  return parts.slice(1, 3).join("/")
}

export function classify(info) {
  const builtins = info.external.filter(name => ["child_process", "fs", "net", "http", "https", "worker_threads", "crypto", "os", "stream", "zlib", "dns", "tls", "readline"].includes(name))
  if (info.external.some(name => SPAWN.has(name))) return { needsNode: "spawns processes", builtins }
  if (info.external.some(name => NATIVE_PACKAGES.test(name))) return { needsNode: "native addon", builtins }
  if (builtins.length) return { needsNode: "Node file/network APIs (portable to Rust)", builtins }
  return { needsNode: "no (pure logic)", builtins }
}

if (process.argv[1] === import.meta.filename) {
  const [output = ".next/astra102/routes.json"] = process.argv.slice(2)
  const routes = routeFiles(path.join(root, "app/api")).sort().map(file => {
    const route = "/" + path.relative(path.join(root, "app"), path.dirname(file)).split(path.sep).join("/")
    const source = fs.readFileSync(file, "utf8")
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter(method => new RegExp(`export\\s+(async\\s+)?(function|const)\\s+${method}\\b`).test(source))
    const info = closure(file)
    return { route, group: routeGroup(route), methods, ...classify(info), closureFiles: info.files, closureLines: info.lines, packages: info.external.filter(name => !/^(fs|path|os|url|util|crypto|stream|events|buffer|child_process|net|http|https|zlib|worker_threads|dns|tls|readline|assert|timers|querystring|string_decoder|perf_hooks|async_hooks|process|v8|module|tty)$/.test(name)), computedDynamicImports: info.computedDynamic, usesCookies: info.usesCookies, streams: info.streams }
  })
  const groups = {}
  for (const route of routes) {
    const group = groups[route.group] ??= { routes: 0, spawns: 0, nativeAddon: 0, nodeApis: 0, pure: 0, streams: 0 }
    group.routes++
    if (route.needsNode === "spawns processes") group.spawns++
    else if (route.needsNode === "native addon") group.nativeAddon++
    else if (route.needsNode.startsWith("Node file")) group.nodeApis++
    else group.pure++
    if (route.streams) group.streams++
  }
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, JSON.stringify({ total: routes.length, groups, routes }, null, 2) + "\n")
  const totals = Object.values(groups).reduce((sum, g) => ({ spawns: sum.spawns + g.spawns, nativeAddon: sum.nativeAddon + g.nativeAddon, nodeApis: sum.nodeApis + g.nodeApis, pure: sum.pure + g.pure }), { spawns: 0, nativeAddon: 0, nodeApis: 0, pure: 0 })
  console.log(JSON.stringify({ total: routes.length, ...totals }))
}
