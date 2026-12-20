import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { buildCodevalancheDesktopReleaseGuardReport } from "../scripts/guard-codevalanche-desktop-release.mjs"

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-release-hygiene-"))
}

function makePackageJson(scriptCount = 90, devDependencyCount = 12) {
  const scripts: Record<string, string> = {}
  for (let index = 0; index < scriptCount; index += 1) scripts[`script:${index}`] = "node --version"
  Object.assign(scripts, {
    build: "next build",
    "typecheck:v2": "tsc --noEmit",
    lint: "eslint .",
    test: "node --test",
    "desktop:tauri:build:windows": "node scripts/build-codevalanche-desktop-tauri-windows.mjs --payload full",
    "desktop:tauri:publish:public": "node scripts/publish-codevalanche-desktop-public-release.mjs",
  })

  const devDependencies: Record<string, string> = {}
  for (let index = 0; index < devDependencyCount; index += 1) devDependencies[`dev-dep-${index}`] = "1.0.0"
  return { name: "codevalanche-release-hygiene-fixture", version: "0.0.0", scripts, devDependencies }
}

function writeJson(filePath: string, value: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8")
}

function runGit(cwd: string, args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

test("release guard rejects an invalid package.json", () => {
  const root = makeTempDir()
  try {
    fs.writeFileSync(path.join(root, "package.json"), "{invalid", "utf8")
    const report = buildCodevalancheDesktopReleaseGuardReport({ repoRoot: root, allowDirty: true })
    assert.equal(report.ok, false)
    assert.equal(report.errors.includes("package_json_missing_or_invalid"), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("release guard rejects a dirty worktree unless explicitly allowed", () => {
  const root = makeTempDir()
  try {
    writeJson(path.join(root, "package.json"), makePackageJson())
    runGit(root, ["init"])
    runGit(root, ["config", "user.email", "codevalanche@example.test"])
    runGit(root, ["config", "user.name", "Codevalanche Release Hygiene"])
    runGit(root, ["add", "package.json"])
    runGit(root, ["commit", "-m", "seed"])
    fs.writeFileSync(path.join(root, "dirty.txt"), "dirty\n", "utf8")

    const blocked = buildCodevalancheDesktopReleaseGuardReport({ repoRoot: root })
    const allowed = buildCodevalancheDesktopReleaseGuardReport({ repoRoot: root, allowDirty: true })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.errors.some((error: string) => error.startsWith("git_worktree_dirty:")), true)
    assert.equal(allowed.errors.some((error: string) => error.startsWith("git_worktree_dirty:")), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
