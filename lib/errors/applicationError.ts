/** Public error metadata is deliberately separate from the diagnostic cause. */
export type ErrorArea = 'local-models' | 'limits' | 'updates'

export const APPLICATION_ERROR_MESSAGE_KEYS = [
  'errors.localModels.failed', 'errors.localModels.invalid', 'errors.localModels.busy',
  'errors.localModels.unavailable', 'errors.localModels.corrupt', 'errors.localModels.diskFull',
  'errors.localModels.downloadInProgress',
  'errors.limits.exceeded', 'errors.limits.failed',
  'errors.updates.failed', 'errors.updates.unavailable', 'errors.updates.invalid',
  'errors.updates.busy', 'errors.updates.trust',
] as const
export type ApplicationErrorMessageKey = typeof APPLICATION_ERROR_MESSAGE_KEYS[number]
export type ApplicationErrorInfo = Readonly<{
  code: string
  area: ErrorArea
  messageKey: ApplicationErrorMessageKey
  retryable: boolean
}>

const DEFAULTS = {
  'local-models': { code: 'local_model_failed', messageKey: 'errors.localModels.failed' },
  limits: { code: 'limit_failed', messageKey: 'errors.limits.failed' },
  updates: { code: 'update_failed', messageKey: 'errors.updates.failed' },
} as const

export class ApplicationError extends Error implements ApplicationErrorInfo {
  readonly code: string
  readonly area: ErrorArea
  readonly messageKey: ApplicationErrorMessageKey
  readonly retryable: boolean

  constructor(input: ApplicationErrorInfo & { cause?: unknown; diagnosticMessage?: string }) {
    super(input.diagnosticMessage ?? input.code, { cause: input.cause })
    this.name = 'ApplicationError'
    this.code = input.code
    this.area = input.area
    this.messageKey = input.messageKey
    this.retryable = input.retryable
  }
}

/** Unknown exception strings are diagnostics, never public codes or copy. */
export function toApplicationError(value: unknown, area: ErrorArea): ApplicationError {
  if (value instanceof ApplicationError && value.area === area) return value
  return new ApplicationError({ ...DEFAULTS[area], area, retryable: false, cause: value })
}

/** The only error wire envelope; causes, messages and stacks stay on the server. */
export function applicationErrorResponse(error: ApplicationError): { ok: false; error: string; errorInfo: ApplicationErrorInfo } {
  return { ok: false, error: error.code, errorInfo: {
    code: error.code, area: error.area, messageKey: error.messageKey, retryable: error.retryable,
  } }
}

/** Validate keys received over the wire before passing them to the translator. */
export function presentApplicationError(
  info: Pick<ApplicationErrorInfo, 'area'> & { messageKey?: unknown },
  translate: (key: ApplicationErrorMessageKey) => string,
): string {
  const area: ErrorArea = Object.hasOwn(DEFAULTS, info.area) ? info.area : 'local-models'
  const prefix = area === 'local-models' ? 'errors.localModels.' : `errors.${area}.`
  const key = typeof info.messageKey === 'string' && info.messageKey.startsWith(prefix)
    && APPLICATION_ERROR_MESSAGE_KEYS.includes(info.messageKey as ApplicationErrorMessageKey)
    ? info.messageKey as ApplicationErrorMessageKey : DEFAULTS[area].messageKey
  return translate(key)
}
