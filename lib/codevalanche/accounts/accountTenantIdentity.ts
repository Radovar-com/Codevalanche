/** Browser-safe account tenant spelling; derivation stays in accountTenant.ts. */
const ACCOUNT_TENANT_PATTERN = /^acct-[0-9a-f]{16}$/

export function isCodevalancheAccountTenantId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_TENANT_PATTERN.test(value)
}
