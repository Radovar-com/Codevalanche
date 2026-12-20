const cursor = raw => typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw))
const refusal = reason => ({ ok: false, status: 400, reason, ...(reason === "page_version_unsupported" ? { supportedPageVersions: [1] } : {}) })

/** Explicit version opt-in; bridge transport knobs never travel upstream. */
export function readRunEventsQuery(query, detail = false, upstream = false) {
  if (!detail && !query.has("pageVersion")) return { ok: true, paged: false, query: "" }
  const allowed = new Set(detail ? ["pageVersion", "seq", "offset", "journalLogId"] : ["afterSeq", "pageVersion", "pageSize", "projection", ...(upstream ? [] : ["wait", "since"])])
  for (const key of query.keys()) if (!allowed.has(key) || query.getAll(key).length !== 1) return refusal("page_query_invalid")
  if (query.get("pageVersion") !== "1") return refusal("page_version_unsupported")
  if (detail) {
    if (!cursor(query.get("seq")) || Number(query.get("seq")) < 1) return refusal("detail_seq_invalid")
    if (!cursor(query.get("offset"))) return refusal("detail_offset_invalid")
    const journal = query.get("journalLogId")
    if (journal !== null && (journal.length < 1 || journal.length > 512 || /[\u0000-\u001f\u007f]/.test(journal))) return refusal("detail_journal_invalid")
    const rebuilt = new URLSearchParams({ pageVersion: "1", seq: query.get("seq"), offset: query.get("offset") })
    if (journal !== null) rebuilt.set("journalLogId", journal)
    return { ok: true, paged: true, query: rebuilt.toString(), seq: Number(query.get("seq")), offset: Number(query.get("offset")), ...(journal !== null ? { journalLogId: journal } : {}) }
  }
  if (!query.has("afterSeq")) return refusal("page_requires_after_seq")
  if (!cursor(query.get("afterSeq"))) return refusal("after_seq_invalid")
  const rawSize = query.get("pageSize") ?? "128"
  if (!cursor(rawSize) || Number(rawSize) < 1 || Number(rawSize) > 128) return refusal("page_size_invalid")
  if (query.has("projection") && query.get("projection") !== "control") return refusal("projection_invalid")
  if (query.has("since") && (!cursor(query.get("since")) || query.get("since") !== query.get("afterSeq"))) return refusal("page_since_invalid")
  if (query.has("wait") && !cursor(query.get("wait"))) return refusal("page_wait_invalid")
  const rebuilt = new URLSearchParams({ afterSeq: query.get("afterSeq"), pageVersion: "1", pageSize: rawSize })
  if (query.has("projection")) rebuilt.set("projection", "control")
  return { ok: true, paged: true, query: rebuilt.toString(), afterSeq: Number(query.get("afterSeq")), pageSize: Number(rawSize) }
}

export function isRunEventsUpstreamAllowed(path) {
  let url
  try { url = new URL(path, "http://bridge.invalid") } catch { return false }
  if (path !== url.pathname + url.search) return false
  if (!/^\/api\/codevalanche-desktop\/agent\/runs\/[A-Za-z0-9_-]{1,128}\/events(?:\/detail)?$/.test(url.pathname)) return false
  const detail = url.pathname.endsWith("/detail")
  const read = readRunEventsQuery(url.searchParams, detail, true)
  return read.ok && (read.paged || url.search === "")
}
