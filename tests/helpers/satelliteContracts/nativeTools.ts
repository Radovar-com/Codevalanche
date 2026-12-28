/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
export { readStoreRestoreReceipt } from "../../../lib/desktop/codevalancheStoreRestoreContract.ts"
import messages from "../../../lib/desktop/terminal/messages.json" with { type: "json" }

/** Strict readers at the native CLI boundaries. Invalid data never gets defaults. */
function fields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
}

export function readStoreCopyList(value: unknown) {
  if (!fields(value) || value.ok !== true || !Array.isArray(value.copies)) return null
  const copies = value.copies
  if (!copies.every(text) || new Set(copies).size !== copies.length) return null
  return { ok: true, copies }
}

export function readStoreRestoreError(value: unknown) {
  if (!fields(value) || value.ok !== false || !text(value.code) || !text(value.detail)) return null
  return { ok: false, code: value.code, detail: value.detail }
}

function choice(value: unknown, ...choices: string[]) {
  return typeof value === "string" && choices.includes(value)
}

export function readBrowserConsentSettings(value: unknown) {
  if (!fields(value)
    || !choice(value.openWebsites, "ask", "allow", "block")
    || !choice(value.downloads, "ask", "allow", "block")
    || !choice(value.webLinkDestination, "in_app", "default_browser")
    || !choice(value.localLinkDestination, "in_app", "default_browser")
    || !choice(value.annotationScreenshots, "always", "ask", "never")
    || typeof value.showFullUrl !== "boolean" || typeof value.askWhereToSaveDownloads !== "boolean"
    || typeof value.downloadDirectory !== "string" || value.downloadDirectory.length > 1024
    || value.downloadDirectory.includes("\0")
    || !Array.isArray(value.siteOverrides) || value.siteOverrides.length > 200) return null
  const origins = new Set<string>()
  for (const row of value.siteOverrides) {
    if (!fields(row) || !text(row.origin) || origins.has(row.origin)
      || !choice(row.openWebsites, "allow", "block", "inherit")
      || !choice(row.downloads, "allow", "block", "inherit")
      || (row.openWebsites === "inherit" && row.downloads === "inherit")) return null
    try {
      const url = new URL(row.origin)
      if (!choice(url.protocol, "http:", "https:") || url.origin !== row.origin) return null
    } catch { return null }
    origins.add(row.origin)
  }
  return value
}

export function readTerminalStatus(value: unknown) {
  if (!fields(value) || !text(value.line)) return null
  for (const [locale, bundle] of Object.entries(messages)) {
    const prefix = `${bundle.running} ${bundle.active} `
    if (!value.line.startsWith(prefix)) continue
    const count = value.line.slice(prefix.length)
    if (/^(0|[1-9]\d*)$/u.test(count) && Number.isSafeInteger(Number(count))) {
      return { locale, active: Number(count) }
    }
  }
  return null
}

export function readStaticPreviewReady(value: unknown) {
  if (!fields(value) || !text(value.line)) return null
  const match = /^\[codevalanche-static-preview\] ready http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(value.line)
  if (!match || Number(match[1]) > 65535) return null
  return { port: Number(match[1]) }
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function readConversationImportReport(value: unknown) {
  if (!fields(value) || !fields(value.run) || !count(value.sourceBytes) || !count(value.uuidCount)
    || !count(value.conversations) || !count(value.messages)
    || value.run.error !== null || value.run.conversationsImported !== value.conversations
    || value.run.messagesImported !== value.messages || !text(value.run.id)
    || typeof value.totalMs !== "number" || !Number.isFinite(value.totalMs) || value.totalMs < 0) return null
  return { conversations: value.conversations, messages: value.messages, sourceBytes: value.sourceBytes }
}

export function readSpeechTranscript(value: unknown) {
  return fields(value) && text(value.text) ? { text: value.text } : null
}

/** A successful owned CLI turn must include the process owner's closure evidence. */
export function readClosedAgentTurn(value: unknown) {
  if (!fields(value) || value.exitCode !== 0 || value.closureConfirmed !== true || value.stopped !== false
    || !fields(value.projection) || value.projection.success !== true || !text(value.projection.answer)
    || !Array.isArray(value.controlFrames)) return null
  return { answer: value.projection.answer, exitCode: value.exitCode, closureConfirmed: value.closureConfirmed }
}

export function readPermissionBridgeInitialization(value: unknown) {
  if (!fields(value) || value.jsonrpc !== "2.0" || (!text(value.id) && !count(value.id))
    || "error" in value || !fields(value.result)) return null
  const { protocolVersion, serverInfo, capabilities } = value.result
  if (protocolVersion !== "2025-06-18" || !fields(serverInfo) || serverInfo.name !== "codevalanche-permission"
    || !text(serverInfo.version) || !fields(capabilities) || !fields(capabilities.tools)) return null
  return { id: value.id, protocolVersion, serverInfo }
}
