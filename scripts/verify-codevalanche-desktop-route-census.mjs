import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const defaultRepoRoot = fileURLToPath(new URL("..", import.meta.url))
const ROUTE_SOURCE_PATTERN = /^route\.(?:js|jsx|ts|tsx)$/u
const BUILT_ROUTE_SUFFIX = "/route.js"

export function buildCodevalancheDesktopRouteCensusReport(input = {}) {
  const sourceRoutes = normalizeUniqueEntries(input.sourceRouteEntries)
  const manifest = input.appPathsManifest
  const errors = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    errors.push("invalid_app_paths_manifest")
  }
  const builtRoutes = normalizeUniqueEntries(
    manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? Object.values(manifest).filter(
        (entry) => typeof entry === "string" && normalizeEntry(entry).endsWith(BUILT_ROUTE_SUFFIX),
      )
      : [],
  )
  if (sourceRoutes.length === 0) errors.push("missing_source_routes")
  if (builtRoutes.length === 0) errors.push("missing_built_routes_manifest_entries")

  const sourceSet = new Set(sourceRoutes)
  const builtSet = new Set(builtRoutes)
  const missingBuiltRoutes = sourceRoutes.filter((entry) => !builtSet.has(entry))
  const staleBuiltRoutes = builtRoutes.filter((entry) => !sourceSet.has(entry))
  if (missingBuiltRoutes.length > 0) {
    errors.push(`missing_built_routes:${missingBuiltRoutes.length}:${missingBuiltRoutes.slice(0, 5).join("|")}`)
  }
  if (staleBuiltRoutes.length > 0) {
    errors.push(`stale_built_routes:${staleBuiltRoutes.length}:${staleBuiltRoutes.slice(0, 5).join("|")}`)
  }

  return {
    ok: errors.length === 0,
    errors,
    sourceRouteCount: sourceRoutes.length,
    builtRouteCount: builtRoutes.length,
    missingBuiltRoutes,
    staleBuiltRoutes,
    routes: sourceRoutes,
  }
}

export function verifyCodevalancheDesktopRouteCensus(input = {}) {
  const repoRoot = path.resolve(input.repoRoot || defaultRepoRoot)
  const appRoot = path.join(repoRoot, "app")
  const manifestPath = path.join(repoRoot, ".next", "server", "app-paths-manifest.json")
  const receiptPath = path.join(
    repoRoot,
    ".next",
    "standalone",
    "codevalanche-desktop-route-census.json",
  )
  const sourceRouteEntries = readSourceRouteEntries(appRoot, repoRoot)
  const manifestBytes = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null
  let appPathsManifest = null
  if (manifestBytes !== null) {
    try {
      appPathsManifest = JSON.parse(manifestBytes)
    } catch {
      appPathsManifest = null
    }
  }
  const report = buildCodevalancheDesktopRouteCensusReport({ sourceRouteEntries, appPathsManifest })
  if (manifestBytes === null) report.errors.unshift("missing_app_paths_manifest")
  report.ok = report.errors.length === 0

  if (input.writeReceipt === true && report.ok) {
    const receipt = {
      schema: "codevalanche.desktop.route-census@1",
      sourceRouteCount: report.sourceRouteCount,
      builtRouteCount: report.builtRouteCount,
      sourceRouteSetSha256: sha256(`${report.routes.join("\n")}\n`),
      appPathsManifestSha256: sha256(manifestBytes),
      routes: report.routes,
    }
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8")
  }

  return { ...report, manifestPath, receiptPath }
}

function readSourceRouteEntries(appRoot, repoRoot) {
  if (!existsSync(appRoot)) return []
  const routes = []
  walk(appRoot, (filePath, name) => {
    if (!ROUTE_SOURCE_PATTERN.test(name)) return
    const relative = normalizeEntry(path.relative(repoRoot, filePath))
    routes.push(relative.replace(/\.(?:js|jsx|ts|tsx)$/u, ".js"))
  })
  return normalizeUniqueEntries(routes)
}

function walk(directory, visit) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) walk(entryPath, visit)
    else if (entry.isFile()) visit(entryPath, entry.name)
  }
}

function normalizeUniqueEntries(entries) {
  return [...new Set((Array.isArray(entries) ? entries : []).map(normalizeEntry).filter(Boolean))]
    .sort(compareCodepoint)
}

function normalizeEntry(value) {
  return typeof value === "string" ? value.trim().replace(/\\/gu, "/").replace(/^\.\//u, "") : ""
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function compareCodepoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

const invokedAsCli = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false

if (invokedAsCli) {
  const report = verifyCodevalancheDesktopRouteCensus({ writeReceipt: true })
  for (const error of report.errors) console.error(`[route-census] ${error}`)
  console.log(
    `[route-census] source=${report.sourceRouteCount} built=${report.builtRouteCount} stale=${report.staleBuiltRoutes.length} missing=${report.missingBuiltRoutes.length}`,
  )
  if (!report.ok) process.exit(1)
}
