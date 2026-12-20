export type CodevalancheOutboundHttpErrorCode =
  | "class_invalid"
  | "url_invalid"
  | "url_too_long"
  | "url_whitespace_forbidden"
  | "url_credentials_forbidden"
  | "url_fragment_forbidden"
  | "scheme_forbidden"
  | "method_forbidden"
  | "request_body_forbidden"
  | "request_body_too_large"
  | "request_header_forbidden"
  | "request_headers_too_large"
  | "dns_resolution_failed"
  | "dns_resolution_invalid"
  | "dns_timeout"
  | "address_forbidden"
  | "queue_full"
  | "queue_timeout"
  | "redirect_forbidden"
  | "redirect_location_invalid"
  | "redirect_limit_exceeded"
  | "response_headers_timeout"
  | "response_body_idle_timeout"
  | "response_total_timeout"
  | "response_body_too_large"
  | "response_encoding_forbidden"
  | "transport_failed"

export class CodevalancheOutboundHttpError extends Error {
  readonly code: CodevalancheOutboundHttpErrorCode

  constructor(code: CodevalancheOutboundHttpErrorCode, detail: string, cause?: unknown) {
    super(`${code}: ${detail}`)
    this.name = "CodevalancheOutboundHttpError"
    this.code = code
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        enumerable: false,
        value: cause,
        writable: true,
      })
    }
  }
}
