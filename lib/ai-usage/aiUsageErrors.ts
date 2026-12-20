/** Typed domain error for Profile AI-usage API validation and ledger pagination. */
export class AiUsageProfileError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "AiUsageProfileError"
    this.code = code
  }
}
