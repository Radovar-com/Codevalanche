/** Typed domain error for runtime locking and wire-protocol parsing. */
export class CodevalancheRuntimeError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheRuntimeError"
    this.code = code
  }
}

export function isCodevalancheRuntimeError(error: unknown, code?: string): error is CodevalancheRuntimeError {
  // By name and code, not instanceof: a second copy of this module in another bundle chunk makes instanceof false.
  return error instanceof Error && error.name === "CodevalancheRuntimeError" && typeof (error as { code?: unknown }).code === "string"
    && (code === undefined || (error as { code?: unknown }).code === code)
}
