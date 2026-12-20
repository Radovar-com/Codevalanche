import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_SATELLITE_PINS,
  resolveCodevalancheDesktopSatellitePins,
  satelliteResourceKey,
} from "../../scripts/codevalanche-desktop-satellite-pins.mjs"

// CV-016 / CV-019 (security audit, 17 Oct 2026): the updater verifier and the
// CLI update host used to be trusted because they matched a manifest lying
// BESIDE them (or merely had the right name). The build now re-hashes the staged
// bytes and compiles that hash into the shell (build.rs -> pinned_satellites.rs).

const repo = path.resolve(import.meta.dirname, "../..")
// Cargo's executable suffix, the rule codevalanche-desktop-satellite-pins.mjs
// names the staged satellites by: `.exe` on Windows, the bare name on Linux.
const EXE = process.platform === "win32" ? ".exe" : ""
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

function stageSatellites(root: string, overrides: Partial<Record<string, string>> = {}) {
  for (const pin of CODEVALANCHE_DESKTOP_SATELLITE_PINS) {
    const directory = path.join(root, ".creator", pin.packageDirectory)
    mkdirSync(directory, { recursive: true })
    const bytes = `MZ ${pin.expectedName}`
    writeFileSync(path.join(directory, pin.expectedName), bytes)
    writeFileSync(path.join(directory, pin.manifestFile), JSON.stringify({
      [pin.nameKey]: pin.expectedName,
      [pin.hashKey]: overrides[pin.env] ?? sha256(bytes),
    }))
  }
}

function withRoot(run: (root: string) => void) {
  const root = mkdtempSync(path.join(tmpdir(), "cv-satellite-pins-"))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("cv016/cv019: the build pins the RE-HASHED bytes of every shipped satellite", () => {
  withRoot((root) => {
    stageSatellites(root)
    const env = resolveCodevalancheDesktopSatellitePins(root, { shipped: () => true })
    assert.deepEqual(Object.keys(env).sort(), [
      "CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256",
      "CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256",
    ])
    assert.equal(env.CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256, sha256(`MZ codevalanche-updater-verification${EXE}`))
    assert.equal(env.CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256, sha256(`MZ codevalanche-cli-update-host${EXE}`))
  })
})

test("cv016/cv019: a staged satellite whose bytes disagree with its manifest stops the build", () => {
  withRoot((root) => {
    stageSatellites(root, { CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256: "0".repeat(64) })
    assert.throws(
      () => resolveCodevalancheDesktopSatellitePins(root, { shipped: () => true }),
      /satellite_hash_mismatch/u,
    )
  })
  withRoot((root) => {
    stageSatellites(root, { CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256: "not-a-hash" })
    assert.throws(
      () => resolveCodevalancheDesktopSatellitePins(root, { shipped: () => true }),
      /satellite_manifest_hash_invalid/u,
    )
  })
})

test("cv016/cv019: a shipped satellite that is not staged stops the build; an unshipped one is skipped", () => {
  withRoot((root) => {
    assert.throws(
      () => resolveCodevalancheDesktopSatellitePins(root, { shipped: () => true }),
      /satellite_manifest_missing/u,
    )
    assert.deepEqual(resolveCodevalancheDesktopSatellitePins(root, { shipped: () => false }), {})
  })
})

test("cv016/cv019: the Tauri build stamps the pins before it compiles the shell, for the payload it ships", () => {
  const script = readFileSync(path.join(repo, "scripts", "build-codevalanche-desktop-tauri-windows.mjs"), "utf8")
  const resolve = script.indexOf("resolveCodevalancheDesktopSatellitePins(repoRoot")
  const shell = script.indexOf('measureAsync("build:shell"')
  assert.ok(resolve > 0 && shell > resolve, "the pins are resolved before build:shell")
  assert.match(script.slice(resolve - 40, shell), /Object\.assign\(baseBuildEnv,/u)
  const payload = readFileSync(path.join(repo, "scripts", "codevalanche-desktop-tauri-payload.mjs"), "utf8")
  for (const pin of CODEVALANCHE_DESKTOP_SATELLITE_PINS) {
    assert.ok(payload.includes(`"${satelliteResourceKey(pin.packageDirectory)}"`), pin.packageDirectory)
  }
})

test("cv016/cv019: build.rs and the shell read exactly the env names the build writes", () => {
  const buildRs = readFileSync(path.join(repo, "desktop", "src-tauri", "build.rs"), "utf8")
  const pinned = readFileSync(
    path.join(repo, "desktop", "src-tauri", "src", "commands", "authorities", "pinned_satellites.rs"),
    "utf8",
  )
  for (const pin of CODEVALANCHE_DESKTOP_SATELLITE_PINS) {
    assert.ok(buildRs.includes(`"${pin.env}"`), `build.rs stamps ${pin.env}`)
    assert.ok(buildRs.includes(`"${pin.manifestFile}"`), `build.rs falls back to ${pin.manifestFile}`)
    assert.ok(buildRs.includes(`"${pin.hashKey}"`), `build.rs reads ${pin.hashKey}`)
    assert.ok(pinned.includes(`env!("${pin.env}")`), `the shell compiles in ${pin.env}`)
  }
})
