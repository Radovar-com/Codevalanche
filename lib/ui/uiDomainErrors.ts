/** Typed domain error for UI motion, icon catalog, theme tokens, and theme provider context. */
export class CodevalancheUiError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheUiError"
    this.code = code
  }
}
