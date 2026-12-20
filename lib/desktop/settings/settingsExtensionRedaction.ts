/** Unknown preferences survive upgrades, but credential fields never become API data. */
const SECRET_FIELDS = new Set([
  "apikey", "xapikey", "xgoogapikey", "authorization", "proxyauthorization",
  "privatekey", "secret", "clientsecret", "headersecret", "signature", "token",
  "accesstoken", "refreshtoken", "idtoken", "password", "credential", "credentials",
])

export function redactCodevalancheSettingsExtensionSecrets(value: unknown, depth = 0): unknown {
  if (depth > 16) return undefined
  if (!value || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(entry => redactCodevalancheSettingsExtensionSecrets(entry, depth + 1))
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => {
      const name = key.toLowerCase().replace(/[-_]/gu, "")
      return !SECRET_FIELDS.has(name) && !/(?:apikey|token|secret|password|privatekey|authorization)$/u.test(name)
    })
    .map(([key, entry]) => [key, redactCodevalancheSettingsExtensionSecrets(entry, depth + 1)]))
}
