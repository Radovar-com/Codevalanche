/** Typed domain error for browser-remote config, bootstrap, navigation, streams, and settings flows. */
export class BrowserRemoteError extends Error {
  /** @type {string} */
  code

  /**
   * @param {string} code
   * @param {string} [message]
   */
  constructor(code, message = code) {
    super(message)
    this.name = "BrowserRemoteError"
    this.code = code
  }
}

/**
 * @param {unknown} error
 * @param {string} [code]
 * @returns {error is BrowserRemoteError}
 */
export function isBrowserRemoteError(error, code) {
  // By name and code, not instanceof: a second copy of this module in another bundle chunk makes instanceof false.
  return error instanceof Error && error.name === "BrowserRemoteError" && typeof error.code === "string" && (code === undefined || error.code === code)
}
