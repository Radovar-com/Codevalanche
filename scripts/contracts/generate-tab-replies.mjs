import { readFileSync, writeFileSync } from "node:fs"
const prefix = "CV_TAB_REPLIES "
const log = readFileSync(0, "utf8").split(/\r?\n/u)
const line = log.find(row => row.startsWith(prefix))
if (!line) throw Error("Missing compiled tab replies")
const { success, errors, commands, ...limits } = JSON.parse(line.slice(prefix.length))
if (success.ok !== true || errors.some(row => row.ok !== false)) throw Error("A tab reply lost its ok")
const file = new URL("../../lib/generated/contracts/desktop-host/tab-replies.ts", import.meta.url)
const type = {
  tabId: "string", workspaceId: "string", url: "string", owner: "string", visible: "boolean",
  direction: '"back" | "forward"',
  bounds: 'import("../../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts").CodevalancheDesktopHostUserBrowserBounds',
  cutouts: 'readonly import("../../../desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts").CodevalancheDesktopHostUserBrowserCutout[]',
}
const requests = Object.entries(commands).map(([name, { required, optional }]) => {
  const keys = [...required, ...optional].map(key => {
    if (!type[key]) throw Error("Unknown tab field " + key)
    return "readonly " + key + (optional.includes(key) ? "?" : "") + ": " + type[key]
  })
  return "  " + name + ": { " + keys.join("; ") + " }"
})
const output = `// Generated from the native tab lifecycle. Do not edit.
import { readExactSerializableRecordOrNull } from "../../../core/readExactSerializableRecord.ts"

export const tabFields = ${JSON.stringify(commands, null, 2)} as const
export const tabLimits = ${JSON.stringify(limits)} as const
const failures = ${JSON.stringify(errors.map(row => row.error))} as const
export type TabFailure = typeof failures[number]
export type TabReply = ${JSON.stringify(success)} | { readonly ok: false; readonly error: TabFailure }
export interface TabRequest {
${requests.join("\n")}
}

export function readTabReply(raw: unknown) {
  if (readExactSerializableRecordOrNull(raw, ["ok"])?.ok === true) return { kind: "applied", ok: true } as const
  const refused = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  const error = failures.find(code => code === refused?.error)
  if (refused?.ok === false && error) return { kind: "refused", ok: false, error } as const
  return { kind: "invalid", ok: false, error: "user_browser_operation_failed" } as const
}

export async function invokeTab(send: (() => Promise<unknown>) | undefined) {
  if (!send) return { kind: "unavailable", ok: false, error: "host_authority_unavailable" } as const
  try { return readTabReply(await send()) }
  catch { return { kind: "transport", ok: false, error: "user_browser_operation_failed" } as const }
}
`
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8").replaceAll("\r", "") !== output) throw Error("Stale tab replies")
} else writeFileSync(file, output)
