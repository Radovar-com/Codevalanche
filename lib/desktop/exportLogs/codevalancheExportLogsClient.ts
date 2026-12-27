import { diagnosticSaveCodes, diagnosticSaveLimits, readDiagnosticSaveResult,
  type DesktopHostArgs } from "../../generated/contracts/desktop-host/index.ts"
import { acceptsDiagnosticDownload, readDiagnosticDiscard, readDiagnosticPreparation, readDiagnosticRefusal, type PreparedDiagnostic } from "../../generated/contracts/workspace-routes/diagnostic-preview.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/diagnostic-pack")
type Fetch = (url: string, init: RequestInit) => Promise<Response>
type SaveArgs = DesktopHostArgs<"diagnostic_export_save">
type Save = (zip: SaveArgs["zip"], title: SaveArgs["title"]) => Promise<unknown>
type ExportGlobal = { codevalancheDesktop?: { windowControls?: { saveDiagnosticPack?: Save } } }
const nativeSave = (): Save | undefined => (globalThis as ExportGlobal).codevalancheDesktop?.windowControls?.saveDiagnosticPack
export const canSaveDiagnosticExport = (): boolean => typeof nativeSave() === "function"

/** Fixed local sidecar route, with no caller-supplied URL or credentials. */
const localFetch: Fetch = (_url, init) => globalThis.fetch(ENDPOINT, { ...init, cache: "no-store", credentials: "same-origin",
  headers: { "content-type": "application/json", "x-codevalanche-request-purpose": "diagnostics-local-export" } })

/** The route's or the save dialog's code (`diagnostic_export_failed`, `diagnostic_save_failed`), never its words. */
const codeOf = (value: unknown): string | null => typeof value === "string" && /^[a-z][a-z0-9_]{2,80}$/u.test(value) ? value : null

async function prepare(deps: { fetch?: Fetch; signal?: AbortSignal }): Promise<PreparedDiagnostic | { code: string | null }> {
  try {
    const response = await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", signal: deps.signal, body: JSON.stringify({ action: "prepare" }) })
    const result = readDiagnosticPreparation(response.ok, await response.json(), response.status)
    if (result.state === "ready") return result
    if (result.state === "discard") await discard(result.token, deps)
    return { code: codeOf(result.error) }
  } catch { return { code: null } }
}

/** A refused download answers JSON with its code; anything else has none. */
async function refusalCode(response: Response): Promise<string | null> {
  try { return readDiagnosticRefusal(response.status, await response.json()) } catch { return null }
}

async function discard(token: string, deps: { fetch?: Fetch }) {
  try {
    const response = await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", body: JSON.stringify({ action: "discard", token }) })
    return readDiagnosticDiscard(response.status, await response.json().catch(() => null))
  } catch { return { state: "unavailable" as const, error: null } }
}

/**
 * The one "Export logs" action: collect the redacted snapshot, take every file
 * of it, and hand the zip to the native save dialog. There is no review step:
 * the person picks where the file goes, and nothing is sent anywhere.
 */
export async function exportCodevalancheLogs(title: string,
  deps: { fetch?: Fetch; save?: Save; signal?: AbortSignal } = {}): Promise<{ ok: true; cancelled: boolean } | { ok: false; stage: "prepare" | "save"; code: string | null }> {
  const save = deps.save ?? nativeSave()
  if (!save) return { ok: false, stage: "prepare", code: null }
  const prepared = await prepare(deps)
  if (!("token" in prepared)) return { ok: false, stage: "prepare", code: prepared.code }
  let code: string | null = null
  try {
    const response = await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", signal: deps.signal, body: JSON.stringify({ action: "download", token: prepared.token, selected: prepared.selected }) })
    if (!acceptsDiagnosticDownload(response)) {
      code = await refusalCode(response)
      throw new Error("download_refused")
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length < diagnosticSaveLimits.minZipBytes || bytes.length > diagnosticSaveLimits.maxZipBytes ||
      new TextEncoder().encode(title).length > diagnosticSaveLimits.titleBytes || /\p{Cc}/u.test(title)) {
      code = diagnosticSaveCodes.Invalid
      throw new Error(code)
    }
    let binary = ""
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
    if (deps.signal?.aborted) throw new Error("aborted")
    const result = readDiagnosticSaveResult(await save(btoa(binary), title))
    if (result?.ok !== true) {
      code = codeOf(result?.error)
      throw new Error("save_failed")
    }
    return { ok: true, cancelled: result.cancelled === true }
  } catch {
    await discard(prepared.token, deps)
    return { ok: false, stage: "save", code }
  }
}

/**
 * The sentence for a failed export, chosen by the code the route or the save
 * dialog answered: the logs could not be collected (`diagnostic_export_failed`,
 * also a snapshot that expired before its download), or the file could not be
 * written where the person chose (`diagnostic_save_failed`). Without a code, the
 * sentence of the stage that failed, as before 27 Nov 2026.
 */
export function codevalancheExportLogsFailureKey(stage: "prepare" | "save", code: string | null):
  "settings.diagnosticExport.collectFailed" | "settings.diagnosticExport.saveFailed" | "settings.diagnosticPack.createFailed" | "settings.diagnosticExport.failed" {
  if (code === "diagnostic_export_failed") return "settings.diagnosticExport.collectFailed"
  if (code === diagnosticSaveCodes.Failed) return "settings.diagnosticExport.saveFailed"
  return stage === "prepare" ? "settings.diagnosticPack.createFailed" : "settings.diagnosticExport.failed"
}
