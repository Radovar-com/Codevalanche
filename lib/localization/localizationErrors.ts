/** Typed domain error for UI localization bundle loading and settings runtime reads. */
export class CodevalancheLocalizationError extends Error {
  readonly code: string

  constructor(code: string, message: string = code) {
    super(message)
    this.name = "CodevalancheLocalizationError"
    this.code = code
  }
}
