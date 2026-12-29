// Every failure of the editor carries a code. The screens show a translated sentence, never the code.
export class MixError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = "MixError"
    this.code = code
  }
}
