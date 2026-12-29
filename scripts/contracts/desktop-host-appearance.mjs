// Standalone so a clean checkout can bootstrap the generated dependency
// before loading generate-desktop-host (which imports the host manifest).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const directory = new URL("../../lib/generated/contracts/desktop-host/", import.meta.url)
const target = new URL("appearance.ts", directory)

export function renderAppearance(input) {
  const rows = input.split(/\r?\n/u).filter(line => line.startsWith("CV_APPEARANCE "))
  if (rows.length !== 1) throw new Error("Expected one compiled CV_APPEARANCE record")
  const data = JSON.parse(rows[0].slice("CV_APPEARANCE ".length))
  for (const name of ["app_icon_get", "app_icon_set", "app_icon_set_badge", "notifications_publish",
    "get_build_info", "boot_report_milestone"]) {
    const operation = data[name]
    if (!operation || !Object.hasOwn(operation, "request") || !Object.keys(operation.response).length ||
      !Object.keys(operation.errors).length || operation.deadlineMs !== null) throw new Error("Invalid " + name)
  }
  if (data.notificationLengthUnit !== "utf16" || data.app_icon_get.request !== null ||
      data.get_build_info.request !== null || !data.app_icon_set.request.iconId.includes("default")) {
    throw new Error("Desktop appearance policy")
  }
  return "// Generated from CV_APPEARANCE by scripts/contracts/desktop-host-appearance.mjs.\n" +
    "export const appearance = " + JSON.stringify(data, null, 2) + " as const\n"
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = renderAppearance(readFileSync(0, "utf8"))
  if (process.argv.includes("--check")) {
    if (output !== readFileSync(target, "utf8").replaceAll("\r\n", "\n")) throw new Error("Stale desktop appearance contract")
  } else {
    mkdirSync(directory, { recursive: true })
    writeFileSync(target, output)
  }
}
