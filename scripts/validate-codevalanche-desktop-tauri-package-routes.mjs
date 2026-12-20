import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const TAURI_WINDOWS_ORCHESTRATOR = "scripts/build-codevalanche-desktop-tauri-windows.mjs"

export function validateCodevalancheDesktopTauriPackageRoutes(scripts = {}) {
  const entries = Object.entries(scripts && typeof scripts === "object" ? scripts : {})
  const errors = []
  const add = (error) => {
    if (!errors.includes(error)) errors.push(error)
  }

  if (entries.some(([name]) => name.startsWith("desktop:electron"))) {
    add("electron_package_route_present")
  }
  if (entries.some(([, command]) => /desktop\/electron|electron-builder|\bnpx\s+electron\b/u.test(String(command)))) {
    add("electron_package_command_present")
  }
  if (entries.some(([, command]) => /write-codevalanche-desktop-update-token\.mjs/u.test(String(command)))) {
    add("obsolete_update_token_generator_present")
  }

  const windowsBuild = scripts["desktop:tauri:build:windows"]
  if (typeof windowsBuild !== "string" || !windowsBuild.includes(TAURI_WINDOWS_ORCHESTRATOR)) {
    add("tauri_windows_orchestrator_missing")
  }
  if (!/--payload\s+full(?:\s|$)/u.test(String(windowsBuild || ""))) {
    add("tauri_windows_full_payload_missing")
  }

  return { ok: errors.length === 0, errors }
}

function runCli() {
  const packagePath = path.join(repoRoot, "package.json")
  const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"))
  const report = validateCodevalancheDesktopTauriPackageRoutes(pkg.scripts)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  if (!report.ok) process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
