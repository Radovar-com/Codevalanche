/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
type CodevalancheAccountCredentialAuthorityRefusal = Readonly<{
  ok: false
  code: string
}>

export function readCodevalancheAccountCredentialAuthorityRefusal(
  value: unknown,
): CodevalancheAccountCredentialAuthorityRefusal | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return null
  const record = value as Record<string, unknown>
  const keys = Reflect.ownKeys(record)
  if (keys.length !== 2 || !keys.includes("ok") || !keys.includes("code")) return null
  if (record.ok !== false || typeof record.code !== "string" || !/^[a-z0-9_]{1,96}$/u.test(record.code)) {
    return null
  }
  return Object.freeze({ ok: false, code: record.code })
}
