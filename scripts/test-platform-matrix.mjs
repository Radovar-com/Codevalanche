#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = new Set(process.argv.slice(2))
const supported = new Set(["--list", "--json", "--native"])
const unknown = [...args].filter((arg) => !supported.has(arg))
if (unknown.length) {
  process.stderr.write(`Unknown matrix option: ${unknown.join(", ")}\n`)
  process.exit(2)
}

const files = [
  // Astra 113 moved the tests into zone folders (tests/<zone>/astra122-*).
  // tests/native holds the explicit native lane (a real helper, a real OS
  // keyring, a disposable HOME and D-Bus session); it asks to run on its own,
  // as test:platform-secrets:native, never inside this host-agnostic matrix.
  ...readdirSync(path.join(root, "tests"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "native")
    .flatMap((zone) => readdirSync(path.join(root, "tests", zone.name)).filter((name) => /^astra122-.*\.test\.m(?:t|j)s$/u.test(name)).map((name) => `tests/${zone.name}/${name}`))
    .sort(),
  "tests/shared/codevalanche-desktop-platform-secrets.test.mts",
  "tests/plugins/codevalanche-desktop-secrets-at-rest.test.mts",
  "tests/plugins/codevalanche-desktop-plugin-secrets-private.test.mts",
  "tests/adapters/codevalanche-desktop-native-child-env.test.mts",
  "tests/codevalanche-desktop-release-readiness.test.mts",
]
if (args.has("--native")) files.push(
  "tests/agents/codevalanche-desktop-codex-cli-process-tree-terminator.test.mts",
)

const report = {
  hostPlatform: process.platform,
  policyPlatforms: ["win32", "darwin"],
  includesNativeAcceptance: args.has("--native"),
  files,
}
if (args.has("--list")) {
  process.stdout.write(args.has("--json") ? `${JSON.stringify(report, null, 2)}\n` : `${files.join("\n")}\n`)
  process.exit(0)
}

process.stdout.write(`Platform matrix: explicit win32/darwin policy inputs; Node host remains ${process.platform}. Native acceptance: ${report.includesNativeAcceptance}.\n`)
const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--test", "--test-concurrency=1", ...files], { cwd: root, stdio: "inherit" })
if (result.error) process.stderr.write(`${result.error.message}\n`)
if (result.signal) process.stderr.write(`Matrix interrupted by ${result.signal}\n`)
process.exit(result.status ?? 1)
