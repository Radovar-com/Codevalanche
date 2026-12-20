import diagnosticsRuntime from "../../../desktop/native/rust/codevalanche-workspace-preview/src/diagnostic_runtime.cjs"

/** Embed the shared diagnostics runtime inside the preview overlay closure. */
export function buildCodevalanchePreviewInspectorDiagnosticsScript() {
  return `
  const installConsoleDiagnostics = (${diagnosticsRuntime})(post, sanitizeText);
`
}
