import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import { linkCodevalancheBuildTree } from "./codevalanche-desktop-build-copy.mjs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// The BUNDLE purge uses the wider repository-only matcher (anchored prefixes
// for .creator staging, campaigns, docs, tests, wiki, cargo-embedded app
// copies, ...) — the trace verifier keeps the narrower contract. See the
// policy module for the 2026-08-30 tracer-forensics rationale.
import { isRepositoryOnlyCodevalancheBundlePath } from "./codevalanche-desktop-standalone-path-policy.mjs"
import { stageCodevalancheInstrumentationTracePolicy } from "./codevalanche-instrumentation-trace-policy.mjs"
import nextConfig from "../next.config.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const standaloneRoot = join(repoRoot, ".next", "standalone")
const src = join(repoRoot, ".next", "static")
const dst = join(standaloneRoot, ".next", "static")
const nodeModulesRoot = join(repoRoot, "node_modules")
const playwrightBrowsersSrc = join(nodeModulesRoot, "playwright-core", "browsers.json")
const playwrightBrowsersDst = join(standaloneRoot, "node_modules", "playwright-core", "browsers.json")
const forbiddenRuntimeDataDirs = [
  ".creator-workspaces",
  "agent-events",
  "audit-chain",
  "codevalanche-engine",
  "codevalanche-models",
]

if (!existsSync(standaloneRoot)) {
  console.log("[stage-static] .next/standalone missing - skipping (run npm run build first)")
  process.exit(0)
}

for (const dir of forbiddenRuntimeDataDirs) {
  const target = join(standaloneRoot, dir)
  if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true })
    console.log(`[stage-static] Removed runtime data from standalone bundle: ${dir}`)
  }
}

if (existsSync(src) && !existsSync(dst)) {
  linkCodevalancheBuildTree(src, dst)
  console.log("[stage-static] Staged .next/static -> .next/standalone/.next/static")
} else if (!existsSync(src)) {
  console.log("[stage-static] .next/static missing - skipping (nothing to stage)")
} else {
  console.log("[stage-static] .next/standalone/.next/static already present - skipping")
}

if (existsSync(playwrightBrowsersSrc) && !existsSync(playwrightBrowsersDst)) {
  mkdirSync(dirname(playwrightBrowsersDst), { recursive: true })
  linkCodevalancheBuildTree(playwrightBrowsersSrc, playwrightBrowsersDst)
  console.log("[stage-static] Staged playwright-core/browsers.json for packaged browser sessions")
} else if (!existsSync(playwrightBrowsersSrc)) {
  console.log("[stage-static] playwright-core/browsers.json missing - packaged browser sessions may be unavailable")
} else {
  console.log("[stage-static] playwright-core/browsers.json already present - skipping")
}

// SPLASH: no staging any more, on purpose (2026-08-30 Electron deletion).
// The single splash source is desktop/src-tauri/shell-assets/splash.html —
// tauri.conf.json's `frontendDist` is `shell-assets`, so the Tauri shell EMBEDS
// it in the binary; no standalone-mirror copy exists to un-ship. The Electron
// resolver that read the mirror (splash-window.cjs) died with the shell. This
// comment stays because the mirror channel silently un-shipped once before
// (ERR_FILE_NOT_FOUND, recorded beside the desktop/native exclude in
// next.config.mjs): if a future shell ever resolves the splash from the
// standalone tree again, it must re-add an explicit staging step here.

// Next emits Windows directory JUNCTIONS under .next/standalone/.next/node_modules
// for serverExternalPackages (pino, playwright,
// ts-morph). electron-builder's asar packer cannot recreate symlinks/junctions on
// Windows unless Developer Mode is on, which fails the packaged build with
// "Could not create symlinks for unpacked assets". Replace each link with a REAL
// copy so packing never needs to create a link — making the build work on any
// Windows machine, no admin/Developer Mode required.
const dereferencedLinks = dereferenceStandaloneLinks(standaloneRoot)
if (dereferencedLinks > 0) {
  console.log(`[stage-static] Dereferenced ${dereferencedLinks} symlink(s)/junction(s) in standalone (Windows-packageable)`)
}

const purgedForbiddenPaths = purgeForbiddenStandalonePaths(standaloneRoot)
for (const relativePath of purgedForbiddenPaths) {
  console.log(`[stage-static] Removed repository-only path from standalone bundle: ${relativePath}`)
}
const remainingForbiddenPaths = collectForbiddenStandalonePaths(standaloneRoot)
if (remainingForbiddenPaths.length > 0) {
  throw new Error(
    `[stage-static] repository-only paths remain after final purge: ${remainingForbiddenPaths.join("|")}`,
  )
}

const tracePolicy = stageCodevalancheInstrumentationTracePolicy({ repoRoot, excludes: nextConfig.outputFileTracingExcludes })
for (const report of tracePolicy) {
  console.log(`[stage-static] Instrumentation declared policy: kept=${report.keptFiles} excluded=${report.removedFiles.length}; raw compiler evidence preserved`)
}

function dereferenceStandaloneLinks(root) {
  const links = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) {
        // A junction/symlink — collect it; do NOT walk INTO it (would follow into
        // the real tree and risk touching the link target).
        links.push(full)
      } else if (stat.isDirectory()) {
        stack.push(full)
      }
    }
  }
  let count = 0
  for (const link of links) {
    const tmp = `${link}.deref-tmp`
    try {
      const realTarget = realpathSync(link)
      // 1) copy the real target's content next to the link
      linkCodevalancheBuildTree(realTarget, tmp, { dereference: true })
      // 2) remove ONLY the link pointer (rmdir/unlink never follows into the
      //    target — unlike rmSync({recursive}), which would delete the real
      //    node_modules package the junction points at)
      try {
        rmdirSync(link)
      } catch {
        unlinkSync(link)
      }
      // 3) move the real copy into the link's place, keeping its (hashed) name.
      // 9 Oct 2026: on Windows a just-copied tree can be held for a moment by
      // the antivirus or the indexer (EPERM/EBUSY/EACCES); the rename is
      // retried, never skipped.
      renameWithTransientRetry(tmp, link)
      count += 1
    } catch (error) {
      // 9 Oct 2026 (EXE c4fde6095): this used to be a WARNING, and the bundle
      // shipped `pino-<hash>.deref-tmp` with no `pino-<hash>`: the server could
      // not load its logger and refused to start. A package that cannot be
      // staged stops the build.
      rmSync(tmp, { recursive: true, force: true })
      throw new Error(`[stage-static] could not dereference ${link}: ${error && error.message ? error.message : error}`)
    }
  }
  return count
}

function renameWithTransientRetry(from, to) {
  const transient = new Set(["EPERM", "EBUSY", "EACCES"])
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (!transient.has(error?.code) || attempt >= 40) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250 * attempt, 1000))
    }
  }
}

function purgeForbiddenStandalonePaths(root) {
  const resolvedRoot = realpathSync(root)
  const removed = collectForbiddenStandalonePaths(resolvedRoot)
  for (const relativePath of removed) {
    const resolvedTarget = join(resolvedRoot, relativePath)
    if (!resolvedTarget.startsWith(`${resolvedRoot}${process.platform === "win32" ? "\\" : "/"}`)) {
      throw new Error(`[stage-static] forbidden path escaped standalone root: ${relativePath}`)
    }
    const entry = lstatSync(resolvedTarget)
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      rmSync(resolvedTarget, { recursive: true, force: true })
    } else {
      unlinkSync(resolvedTarget)
    }
  }
  return removed
}

function collectForbiddenStandalonePaths(root) {
  const resolvedRoot = realpathSync(root)
  const matches = []
  const stack = [resolvedRoot]
  while (stack.length > 0) {
    const directory = stack.pop()
    if (!directory) continue
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name)
      const relativePath = target.slice(resolvedRoot.length + 1).replace(/\\/gu, "/")
      if (isRepositoryOnlyCodevalancheBundlePath(relativePath)) {
        matches.push(relativePath)
        continue
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(target)
    }
  }
  return matches.sort()
}
