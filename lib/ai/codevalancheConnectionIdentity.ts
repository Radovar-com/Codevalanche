/** Opaque native instance identity, shared by wire validation and pure observers. */
export const CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN = /^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

export function isCodevalancheConnectionInstanceId(value: unknown): value is string {
  return typeof value === "string" && CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN.test(value)
}
