/**
 * Whether the server persisted exactly this assistant body: SHA-256 over its UTF-16LE code units,
 * compared to the digest the run result carries. Missing input or no Web Crypto means "unknown" (false).
 */
export async function matchesPersistedAssistantBody(body: string | null, expected: string | undefined): Promise<boolean> {
  if (!body || !expected || !/^[a-f0-9]{64}$/u.test(expected) || !globalThis.crypto?.subtle) return false
  const bytes = new DataView(new ArrayBuffer(body.length * 2))
  for (let index = 0; index < body.length; index += 1) bytes.setUint16(index * 2, body.charCodeAt(index), true)
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") === expected
  } catch {
    return false
  }
}
