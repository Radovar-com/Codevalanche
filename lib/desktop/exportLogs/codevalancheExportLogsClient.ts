import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/diagnostic-pack")
type Fetch = (url: string, init: RequestInit) => Promise<Response>
type Save = (zip: string, title: string) => Promise<{ ok?: boolean; cancelled?: boolean; error?: unknown }>
type ExportGlobal = { codevalancheDesktop?: { windowControls?: { saveDiagnosticPack?: Save } } }
const nativeSave = (): Save | undefined => (globalThis as ExportGlobal).codevalancheDesktop?.windowControls?.saveDiagnosticPack
export const canSaveDiagnosticExport = (): boolean => typeof nativeSave() === "function"

/** Fixed local sidecar route, with no caller-supplied URL or credentials. */
const localFetch: Fetch = (_url, init) => globalThis.fetch(ENDPOINT, { ...init, cache: "no-store", credentials: "same-origin",
  headers: { "content-type": "application/json", "x-codevalanche-request-purpose": "diagnostics-local-export" } })

/** The route's or the save dialog's code (`diagnostic_export_failed`, `diagnostic_save_failed`), never its words. */
const codeOf = (value: unknown): string | null => typeof value === "string" && /^[a-z][a-z0-9_]{2,80}$/u.test(value) ? value : null

async function prepare(deps: { fetch?: Fetch; signal?: AbortSignal }): Promise<{ token: string; preview: { files: readonly { path: string }[] } } | { code: string | null }> {
  try {
    const response = await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", signal: deps.signal, body: JSON.stringify({ action: "prepare" }) })
    const body = await response.json()
    if (!response.ok || body?.ok !== true || typeof body.token !== "string" || !Array.isArray(body.preview?.files)) return { code: codeOf(body?.error) }
    return { token: body.token, preview: body.preview }
  } catch { return { code: null } }
}

/** A refused download answers JSON with its code; anything else has none. */
async function refusalCode(response: Response): Promise<string | null> {
  try { return codeOf((await response.json())?.error) } catch { return null }
}

async function discard(token: string, deps: { fetch?: Fetch }): Promise<void> {
  try { await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", body: JSON.stringify({ action: "discard", token }) }) } catch { /* An expired snapshot cannot be downloaded. */ }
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
  const selected = prepared.preview.files.map(file => file.path)
  let code: string | null = null
  try {
    if (!selected.length) throw new Error("nothing_collected")
    const response = await (deps.fetch ?? localFetch)(ENDPOINT, { method: "POST", signal: deps.signal, body: JSON.stringify({ action: "download", token: prepared.token, selected }) })
    if (!response.ok || response.headers.get("content-type") !== "application/zip") {
      code = await refusalCode(response)
      throw new Error("download_refused")
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > 2 * 1024 * 1024 + 64 * 1024) throw new Error("zip_too_large")
    let binary = ""
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
    if (deps.signal?.aborted) throw new Error("aborted")
    const result = await save(btoa(binary), title)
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
  if (code === "diagnostic_save_failed") return "settings.diagnosticExport.saveFailed"
  return stage === "prepare" ? "settings.diagnosticPack.createFailed" : "settings.diagnosticExport.failed"
}
