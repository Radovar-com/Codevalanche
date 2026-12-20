import type { CodevalancheProviderDriverId } from "./providerIdentity.ts"

const TEXT_MODEL_PROVIDER_RESPONSE_ERROR_CODE =
  "text_model_provider_response_invalid"

export type TextModelProviderResponseCauseCode =
  | "malformed_json"
  | "empty_response"
  | "invalid_response"
  /**
   * The model generated, and what it generated was reasoning with no answer.
   *
   * Distinct from `empty_response` because the two are opposite claims about
   * the same payload. `empty_response` asserts the provider produced nothing;
   * measurement on gemma-4-12B showed Codevalanche publishing that sentence for a
   * frame whose own `usage` reported 400 completion tokens. Reporting a
   * generation as an emptiness is a claim the payload contradicts, and this
   * repo's law is that a claim the product cannot substantiate is not displayed
   * as fact.
   */
  | "reasoning_only_response"

export type TextModelProviderFailure = Readonly<{
  providerId: CodevalancheProviderDriverId
  failureClass: "schema_validation"
  causeCode: TextModelProviderResponseCauseCode
}>

export type TextModelProviderErrorOptions = Readonly<{
  cause?: unknown
  retryable?: boolean
}>

export class TextModelProviderError extends Error {
  readonly code = TEXT_MODEL_PROVIDER_RESPONSE_ERROR_CODE
  readonly providerId: CodevalancheProviderDriverId
  readonly failureClass = "schema_validation" as const
  readonly causeCode: TextModelProviderResponseCauseCode
  readonly retryable: boolean

  constructor(
    providerId: CodevalancheProviderDriverId,
    causeCode: TextModelProviderResponseCauseCode,
    options: TextModelProviderErrorOptions = {},
  ) {
    super(formatTextModelProviderResponseFailure(providerId, causeCode), {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    })
    this.name = "TextModelProviderError"
    this.providerId = providerId
    this.causeCode = causeCode
    this.retryable = options.retryable !== false
  }
}

export function isTextModelProviderError(
  error: unknown,
): error is TextModelProviderError {
  return error instanceof TextModelProviderError
}

export function createTextModelProviderResponseError(
  providerId: CodevalancheProviderDriverId,
  causeCode: TextModelProviderResponseCauseCode,
  options: TextModelProviderErrorOptions = {},
): TextModelProviderError {
  return new TextModelProviderError(providerId, causeCode, options)
}

export function buildTextModelProviderFailure(
  providerId: CodevalancheProviderDriverId,
  causeCode: TextModelProviderResponseCauseCode,
): TextModelProviderFailure {
  return Object.freeze({
    providerId,
    failureClass: "schema_validation",
    causeCode,
  })
}

export function formatTextModelProviderResponseFailure(
  providerId: CodevalancheProviderDriverId,
  causeCode: TextModelProviderResponseCauseCode,
): string {
  switch (causeCode) {
    case "malformed_json":
      return `${providerId} provider returned malformed JSON.`
    case "empty_response":
      return `${providerId} provider returned an empty response.`
    case "invalid_response":
      return `${providerId} provider returned an invalid response.`
    case "reasoning_only_response":
      return `${providerId} model returned reasoning but no answer text.`
  }
}

function classifyTextModelProviderResponseParseError(
  error: unknown,
): TextModelProviderResponseCauseCode | null {
  if (isTextModelProviderError(error)) return error.causeCode
  if (!(error instanceof SyntaxError)) return null
  return /unexpected end|end of json input|unterminated|eof/iu.test(error.message)
    ? "empty_response"
    : "malformed_json"
}

export function wrapTextModelProviderResponseParseError(
  providerId: CodevalancheProviderDriverId,
  error: unknown,
): unknown {
  if (isTextModelProviderError(error)) return error
  const causeCode = classifyTextModelProviderResponseParseError(error)
  return causeCode
    ? createTextModelProviderResponseError(providerId, causeCode, { cause: error })
    : error
}

export async function readTextModelProviderJsonResponse(
  providerId: CodevalancheProviderDriverId,
  response: Pick<Response, "json" | "text">,
): Promise<unknown> {
  if (response instanceof Response) {
    const body = await response.text()
    if (!body.trim()) {
      throw createTextModelProviderResponseError(providerId, "empty_response")
    }
    try {
      return JSON.parse(body) as unknown
    } catch (error) {
      throw createTextModelProviderResponseError(providerId, "malformed_json", {
        cause: error,
      })
    }
  }

  try {
    return await response.json()
  } catch (error) {
    // Empty versus malformed is a fact about the body, not about the wording of
    // the parser's SyntaxError ("Unterminated string ..." is a body that was cut
    // off, not one that never came). When the body can still be read, it
    // decides; the phrase is only the fallback for a body that cannot.
    if (error instanceof SyntaxError) {
      let body: string | null = null
      try {
        body = await response.text()
      } catch {
        body = null
      }
      if (typeof body === "string") {
        throw createTextModelProviderResponseError(
          providerId,
          body.trim() ? "malformed_json" : "empty_response",
          { cause: error },
        )
      }
    }
    throw wrapTextModelProviderResponseParseError(providerId, error)
  }
}

export function requireTextModelProviderResponseText(
  providerId: CodevalancheProviderDriverId,
  text: string,
): string {
  if (!text.trim()) {
    throw createTextModelProviderResponseError(providerId, "empty_response")
  }
  return text
}
