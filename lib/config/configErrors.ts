/** Typed domain error for environment configuration validation. */
export class CodevalancheConfigError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheConfigError"
    this.code = code
  }
}
