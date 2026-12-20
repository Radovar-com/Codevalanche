import * as fs from "node:fs"
import * as path from "node:path"

type CodevalancheSessionRevocationGlobal = typeof globalThis & {
  __codevalancheSessionRevocations?: Map<string, number> | undefined
  __codevalancheSessionRevocationsLoadedFrom?: string | null
  __codevalancheSessionRevocationsLoadFailedFrom?: string | null
  __codevalancheSessionRevocationsUnreadableFrom?: string | null
  __codevalancheSessionRevocationIntegrityResetAtMs?: number | null
  __codevalancheSessionRevocationsDiskStamp?: string | null
}

export function buildCodevalancheSessionRevocationKey(input: {
  userId: string
  jti: string
}) {
  return `${input.userId}:${input.jti}`
}

/**
 * Revocations survive sidecar restarts on desktop installs: when
 * CODEVALANCHE_DESKTOP_USER_DATA_DIR is set, the revocation set is mirrored to an
 * atomic JSON file and reloaded lazily on first use after a restart. Without a
 * desktop user-data root (plain dev server), behavior stays in-memory. A
 * corrupted or unreadable mirror fails closed: an integrity watermark keeps
 * every pre-recovery token quarantined across subsequent restarts. When the
 * shell answers session routes itself (see
 * `codevalancheSessionRevocationMirrorIsShared`), a mirror that cannot be read
 * (EBUSY, EACCES, EMFILE...) also fails closed, but is read again on the next
 * check, as the shell's native path does; it is replaced only behind a fresh
 * watermark.
 */
function resolveCodevalancheSessionRevocationStorePath(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const root = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR
  if (typeof root !== "string" || root.trim().length === 0) return null
  const authRoot = path.join(root.trim(), "auth")
  const current = path.join(authRoot, "codevalanche-session-revocations.json")
  const legacy = path.join(authRoot, "creator-session-revocations.json")
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current
}

/**
 * The shell's native routes read the mirror afresh on every request
 * (`desktop/src-tauri/src/proxy/http_ingress/revocation.rs`). Only when the
 * shell declares that it serves them (`declare_mirror_reader`, set exactly
 * when it built them; the flags alone can reach Node from an env file the shell
 * never reads) does an unreadable mirror stop being a deny for the life of the
 * process; otherwise that one stays exactly as it always was.
 */
function codevalancheSessionRevocationMirrorIsShared(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  return env.CODEVALANCHE_DESKTOP_SHELL_READS_REVOCATION_MIRROR === "1"
}

function loadPersistedRevocations(storePath: string): {
  store: Map<string, number>
  loadFailed: boolean
  unreadable: boolean
  integrityResetAtMs: number | null
} {
  let text: string
  try {
    if (!fs.existsSync(storePath)) {
      return { store: new Map(), loadFailed: false, unreadable: false, integrityResetAtMs: null }
    }
    text = fs.readFileSync(storePath, "utf8")
  } catch {
    return codevalancheSessionRevocationMirrorIsShared()
      ? { store: new Map(), loadFailed: true, unreadable: true, integrityResetAtMs: null }
      : { store: new Map(), loadFailed: true, unreadable: false, integrityResetAtMs: Date.now() }
  }
  try {
    const parsed = JSON.parse(text) as {
      version?: number
      revocations?: Record<string, number>
      integrityResetAtMs?: number | null
    }
    if (
      !parsed
      || ![1, 2].includes(parsed.version ?? -1)
      || !parsed.revocations
      || typeof parsed.revocations !== "object"
      || (
        parsed.version === 2
        && parsed.integrityResetAtMs !== null
        && parsed.integrityResetAtMs !== undefined
        && !Number.isFinite(parsed.integrityResetAtMs)
      )
    ) {
      return {
        store: new Map(),
        loadFailed: true,
        unreadable: false,
        integrityResetAtMs: Date.now(),
      }
    }
    const now = Date.now()
    const entries = Object.entries(parsed.revocations)
      .filter(([, expiresAtMs]) => Number.isFinite(expiresAtMs) && expiresAtMs > now)
    return {
      store: new Map(entries),
      loadFailed: false,
      unreadable: false,
      integrityResetAtMs: parsed.version === 2
        && Number.isFinite(parsed.integrityResetAtMs)
        ? Number(parsed.integrityResetAtMs)
        : null,
    }
  } catch {
    return {
      store: new Map(),
      loadFailed: true,
      unreadable: false,
      integrityResetAtMs: Date.now(),
    }
  }
}

function persistRevocations(
  store: Map<string, number>,
  storePath: string,
  integrityResetAtMs: number | null,
  deps: Pick<typeof fs, "mkdirSync" | "writeFileSync" | "renameSync" | "rmSync"> = fs,
): boolean {
  const temporaryPath = `${storePath}.${process.pid}.tmp`
  try {
    deps.mkdirSync(path.dirname(storePath), { recursive: true })
    deps.writeFileSync(
      temporaryPath,
      JSON.stringify({
        version: 2,
        revocations: Object.fromEntries(store),
        integrityResetAtMs,
      }),
      { encoding: "utf8", mode: 0o600 },
    )
    deps.renameSync(temporaryPath, storePath)
    return true
  } catch {
    try {
      deps.rmSync(temporaryPath, { force: true })
    } catch {
      // Do not replace the primary persistence outcome with cleanup details.
    }
    return false
  }
}

function getCodevalancheSessionRevocationStore(): Map<string, number> {
  const sessionGlobal = globalThis as CodevalancheSessionRevocationGlobal
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  const retry = storePath !== null
    && sessionGlobal.__codevalancheSessionRevocations !== undefined
    && sessionGlobal.__codevalancheSessionRevocationsLoadedFrom === storePath
    && sessionGlobal.__codevalancheSessionRevocationsUnreadableFrom === storePath
  if (
    sessionGlobal.__codevalancheSessionRevocations === undefined
    || sessionGlobal.__codevalancheSessionRevocationsLoadedFrom !== (storePath ?? null)
    || retry
  ) {
    const loaded = storePath
      ? loadPersistedRevocations(storePath)
      : {
        store: new Map<string, number>(),
        loadFailed: false,
        unreadable: false,
        integrityResetAtMs: null,
      }
    // Revocations taken while the mirror could not be read are kept, in the
    // same map a caller may still hold.
    const store = retry ? sessionGlobal.__codevalancheSessionRevocations! : loaded.store
    if (retry) {
      for (const [key, expiresAtMs] of loaded.store) store.set(key, Math.max(store.get(key) ?? expiresAtMs, expiresAtMs))
    }
    sessionGlobal.__codevalancheSessionRevocations = store
    sessionGlobal.__codevalancheSessionRevocationsLoadedFrom = storePath ?? null
    sessionGlobal.__codevalancheSessionRevocationsLoadFailedFrom = loaded.loadFailed
      ? storePath
      : null
    sessionGlobal.__codevalancheSessionRevocationsUnreadableFrom = loaded.unreadable
      ? storePath
      : null
    sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs = loaded.integrityResetAtMs
    sessionGlobal.__codevalancheSessionRevocationsDiskStamp = storePath && !loaded.loadFailed ? diskStamp(storePath) : null
  }
  return sessionGlobal.__codevalancheSessionRevocations
}

function diskStamp(storePath: string): string | null {
  try {
    const stat = fs.statSync(storePath)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return null
  }
}

/**
 * The shell's account authority (FN-7) revokes sessions and repairs the mirror
 * in the same file. Whatever another writer committed since this process last
 * looked is taken in (entries kept at their latest expiry, the later
 * watermark), so neither a check here nor this process's next write loses it.
 * A mirror that does not parse now is left to the integrity path.
 */
function absorbOtherCodevalancheSessionRevocationWriters(store: Map<string, number>, storePath: string) {
  const sessionGlobal = globalThis as CodevalancheSessionRevocationGlobal
  if (sessionGlobal.__codevalancheSessionRevocationsLoadFailedFrom === storePath) return
  const stamp = diskStamp(storePath)
  if (stamp === null || stamp === sessionGlobal.__codevalancheSessionRevocationsDiskStamp) return
  const loaded = loadPersistedRevocations(storePath)
  if (loaded.loadFailed) return
  sessionGlobal.__codevalancheSessionRevocationsDiskStamp = stamp
  for (const [key, expiresAtMs] of loaded.store) store.set(key, Math.max(store.get(key) ?? expiresAtMs, expiresAtMs))
  const current = sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs
  if (loaded.integrityResetAtMs !== null && !(Number.isFinite(current) && Number(current) >= loaded.integrityResetAtMs)) {
    sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs = loaded.integrityResetAtMs
  }
}

/**
 * Writes the mirror. One that could not be read is replaced only behind a
 * fresh watermark, so no token it may have listed comes back.
 */
function commitCodevalancheSessionRevocations(
  store: Map<string, number>,
  storePath: string,
  persistence?: Pick<typeof fs, "mkdirSync" | "writeFileSync" | "renameSync" | "rmSync">,
): boolean {
  const sessionGlobal = globalThis as CodevalancheSessionRevocationGlobal
  absorbOtherCodevalancheSessionRevocationWriters(store, storePath)
  const unreadable = sessionGlobal.__codevalancheSessionRevocationsUnreadableFrom === storePath
  const integrityResetAtMs = sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs
    ?? (unreadable ? Date.now() : null)
  const persisted = persistRevocations(store, storePath, integrityResetAtMs, persistence)
  if (persisted) {
    sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs = integrityResetAtMs
    sessionGlobal.__codevalancheSessionRevocationsLoadFailedFrom = null
    sessionGlobal.__codevalancheSessionRevocationsUnreadableFrom = null
    sessionGlobal.__codevalancheSessionRevocationsDiskStamp = diskStamp(storePath)
  }
  return persisted
}

function codevalancheSessionRevocationStoreLoadFailed() {
  const sessionGlobal = globalThis as CodevalancheSessionRevocationGlobal
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  getCodevalancheSessionRevocationStore()
  return Boolean(
    storePath
    && sessionGlobal.__codevalancheSessionRevocationsLoadFailedFrom === storePath
  )
}

/**
 * Repairs only the integrity metadata of a corrupt mirror before issuing a new
 * session. The persisted watermark keeps every pre-recovery token denied while
 * allowing tokens signed afterwards. Failure is fatal to issuance.
 */
export function ensureCodevalancheSessionRevocationStoreIntegrity(deps: {
  persistence?: Pick<typeof fs, "mkdirSync" | "writeFileSync" | "renameSync" | "rmSync">
} = {}) {
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  if (!storePath) return true
  const store = getCodevalancheSessionRevocationStore()
  if (!codevalancheSessionRevocationStoreLoadFailed()) return true
  return commitCodevalancheSessionRevocations(store, storePath, deps.persistence)
}

export function nextCodevalancheSessionIssuedAtMs(nowMs = Date.now()) {
  const store = getCodevalancheSessionRevocationStore()
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  if (storePath) absorbOtherCodevalancheSessionRevocationWriters(store, storePath)
  const integrityResetAtMs = (globalThis as CodevalancheSessionRevocationGlobal)
    .__codevalancheSessionRevocationIntegrityResetAtMs
  return Number.isFinite(integrityResetAtMs)
    ? Math.max(nowMs, Number(integrityResetAtMs) + 1)
    : nowMs
}

export function revokeCodevalancheSessionJti(input: {
  userId: string
  jti: string
  expiresAt: string
}, deps: {
  persistence?: Pick<typeof fs, "mkdirSync" | "writeFileSync" | "renameSync" | "rmSync">
} = {}) {
  const expiresAtMs = Date.parse(input.expiresAt)
  if (!input.userId || !input.jti || !Number.isFinite(expiresAtMs)) return false
  const store = getCodevalancheSessionRevocationStore()
  pruneExpiredCodevalancheSessionRevocations(Date.now())
  store.set(buildCodevalancheSessionRevocationKey(input), expiresAtMs)
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  if (storePath) {
    // The logout API must not acknowledge a revocation that would disappear
    // on sidecar restart. Keep the in-memory deny entry, but report failure so
    // Electron retains its encrypted retry tombstone until the atomic mirror
    // commit succeeds.
    return commitCodevalancheSessionRevocations(store, storePath, deps.persistence)
  }
  return true
}

export function isCodevalancheSessionJtiRevoked(input: {
  userId: string
  jti: string | null | undefined
  issuedAtMs?: number | null
}) {
  if (!input.userId) return false
  // A corrupt/unreadable durable deny-list must log sessions out, never turn
  // every previously revoked token back into a valid one after restart.
  if (codevalancheSessionRevocationStoreLoadFailed()) return true
  const storePath = resolveCodevalancheSessionRevocationStorePath()
  if (storePath) absorbOtherCodevalancheSessionRevocationWriters(getCodevalancheSessionRevocationStore(), storePath)
  const integrityResetAtMs = (globalThis as CodevalancheSessionRevocationGlobal)
    .__codevalancheSessionRevocationIntegrityResetAtMs
  if (
    Number.isFinite(integrityResetAtMs)
    && (
      !Number.isFinite(input.issuedAtMs)
      || Number(input.issuedAtMs) <= Number(integrityResetAtMs)
    )
  ) {
    return true
  }
  if (!input.jti) return false
  pruneExpiredCodevalancheSessionRevocations(Date.now())
  return getCodevalancheSessionRevocationStore().has(buildCodevalancheSessionRevocationKey({
    userId: input.userId,
    jti: input.jti,
  }))
}

/**
 * Clears the in-memory store AND the lazy-load marker — but never the disk
 * mirror. Calling this simulates a process restart in tests: the next check
 * reloads whatever was persisted.
 */
export function resetCodevalancheSessionRevocationsForTesting() {
  const sessionGlobal = globalThis as CodevalancheSessionRevocationGlobal
  sessionGlobal.__codevalancheSessionRevocations = undefined
  sessionGlobal.__codevalancheSessionRevocationsLoadedFrom = null
  sessionGlobal.__codevalancheSessionRevocationsLoadFailedFrom = null
  sessionGlobal.__codevalancheSessionRevocationsUnreadableFrom = null
  sessionGlobal.__codevalancheSessionRevocationIntegrityResetAtMs = null
  sessionGlobal.__codevalancheSessionRevocationsDiskStamp = null
}

function pruneExpiredCodevalancheSessionRevocations(nowMs: number) {
  const store = getCodevalancheSessionRevocationStore()
  for (const [key, expiresAtMs] of store.entries()) {
    if (expiresAtMs <= nowMs) {
      store.delete(key)
    }
  }
}
