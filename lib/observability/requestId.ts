export const REQUEST_ID_HEADER = "x-request-id"

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

export function createRequestId() {
  return `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
}

export function normalizeRequestId(value: string | null | undefined) {
  const normalized = (value || "").trim()
  return REQUEST_ID_PATTERN.test(normalized) ? normalized : null
}

export function resolveRequestId(headers: Headers) {
  return normalizeRequestId(headers.get(REQUEST_ID_HEADER)) || createRequestId()
}
