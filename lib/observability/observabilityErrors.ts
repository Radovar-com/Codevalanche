/** Typed domain error for audit sinks, webhook emission, and rotating log files. */
export class CodevalancheObservabilityError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheObservabilityError"
    this.code = code
  }
}
