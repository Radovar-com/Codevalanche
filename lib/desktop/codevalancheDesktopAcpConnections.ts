import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { withCodevalancheFileLock } from "../agent/codevalancheFileLock.ts"
import { writeJsonFileAtomicSync } from "../codevalanche/workspace/workspaceAtomicWriteSync.ts"
import { CodevalancheConnectionInstanceIdSchema } from "../ai/codevalancheConnectionsContracts.ts"
import { CODEVALANCHE_ACP_API_KEY_PROVIDERS } from "./codevalancheAcpAuthPolicy.ts"
import { CodevalancheAcpLaunchArgumentsSchema, CodevalancheAcpStoredLaunchEnvironmentSchema } from "./codevalancheAcpLaunchInputs.ts"

const revision = z.number().int().positive().safe()
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const create = z.object({ requestId: z.string().uuid(), agentId: z.string().regex(/^(?:registry|manual|dedicated):[A-Za-z0-9._-]{1,128}$/u),
  label: z.string().trim().min(1).max(256), registryRevision: hash.nullable(),
  /** Server-calculated digest of the full setup body; public requests cannot supply it. */
  requestFingerprint: hash.optional() }).strict()
const launch = z.object({ command: z.string().refine(value => path.isAbsolute(value)), args: CodevalancheAcpLaunchArgumentsSchema,
  environment: CodevalancheAcpStoredLaunchEnvironmentSchema,
  credentialConnectionId: CodevalancheConnectionInstanceIdSchema.nullable(),
  credentialProviderId: z.enum(CODEVALANCHE_ACP_API_KEY_PROVIDERS).optional(),
  dedicatedAgent: z.enum(["grok-build", "cursor", "kimi-code", "antigravity", "opencode", "pi", "muse"]).optional(),
  protocol: z.enum(["acp", "opencode_http", "pi_rpc", "muse_msp"]).optional(),
  nativeProviderId: z.string().min(1).max(128).optional(),
}).passthrough()
const probe = z.object({ protocolVersion: z.literal(1).nullable(), protocol: z.enum(["acp", "opencode_http", "pi_rpc", "muse_msp"]).optional(), agentInfo: z.record(z.string(), z.unknown()).nullable(),
  agentCapabilities: z.record(z.string(), z.unknown()), authMethods: z.array(z.object({ id: z.string(), name: z.string().nullable(), type: z.string().nullable().optional() })),
  observedAt: z.number().nonnegative().safe(),
  sessionCreated: z.boolean().optional(), sessionError: z.string().regex(/^acp_[a-z0-9_]{1,80}$/u).optional(),
  authenticatedMethodId: z.string().min(1).max(128).optional(),
  models: z.record(z.string(), z.unknown()).optional(), modes: z.record(z.string(), z.unknown()).optional(),
  configOptions: z.array(z.record(z.string(), z.unknown())).max(128).optional(),
  nativeProviderId: z.string().min(1).max(128).optional(),
  nativeModels: z.array(z.object({ id: z.string().min(1).max(512), label: z.string().min(1).max(256) }).strict()).max(4096).optional(),
  effectiveModelId: z.string().min(1).max(512).nullable().optional(),
  nativeAuthenticated: z.boolean().optional(),
}).passthrough()
const connection = create.extend({
  schemaVersion: z.literal(1), connectionId: CodevalancheConnectionInstanceIdSchema, requestFingerprint: hash,
  revision, enabledForNewRuns: z.boolean(), state: z.enum(["pending", "installing", "initialized", "failed"]),
  detached: z.boolean().default(false),
  launch: launch.nullable(), installation: z.record(z.string(), z.unknown()).nullable(), probe: probe.nullable(),
  error: z.string().regex(/^[a-z0-9_]{1,96}$/u).nullable(),
}).passthrough()
export type CodevalancheDesktopAcpConnection = z.infer<typeof connection>
const ACP_STORE_MAX_ENTRIES = 1024, ACP_STORE_MAX_BYTES = 4 * 1024 * 1024
const state = z.object({ schemaVersion: z.literal(1), entries: z.array(connection).max(ACP_STORE_MAX_ENTRIES) }).passthrough()
  .refine(value => new Set(value.entries.map(entry => entry.connectionId)).size === value.entries.length
    && new Set(value.entries.map(entry => entry.requestId)).size === value.entries.length)
const patch = connection.pick({ label: true, enabledForNewRuns: true, state: true, launch: true, installation: true, probe: true, error: true }).partial().strict()

const ACP_INTERRUPTED_SWEEP = Symbol.for("codevalanche.acp.interrupted-installing-sweep")

/** Connection metadata in the existing desktop profile. Uses the shipped file lock and atomic writer. No keys. */
export function createCodevalancheDesktopAcpConnections(profileRoot: string) {
  if (!path.isAbsolute(profileRoot)) throw new Error("acp_managed_profile_required")
  const root = realpathSync(profileRoot)
  if (!lstatSync(profileRoot).isDirectory() || lstatSync(profileRoot).isSymbolicLink()) throw new Error("acp_managed_profile_required")
  const file = path.join(root, "acp-connections.json")
  function read(): z.infer<typeof state> {
    if (!existsSync(file)) return { schemaVersion: 1, entries: [] }
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > ACP_STORE_MAX_BYTES) throw new Error()
      return state.parse(JSON.parse(readFileSync(file, "utf8")))
    } catch { throw new Error("acp_configuration_unavailable") }
  }
  function mutate<T>(fn: (document: z.infer<typeof state>) => T): T {
    return withCodevalancheFileLock({ lockPath: file + ".lock", onHeld: "acp_configuration_busy", fn: () => {
      const document = read(), result = fn(document)
      // Never confirm a document read() would refuse: that would lose every ACP
      // connection. The oldest removal tombstones give way first; past that the
      // change itself is refused before anything is written.
      while (document.entries.length > ACP_STORE_MAX_ENTRIES) {
        const oldest = document.entries.findIndex(entry => entry.detached)
        if (oldest < 0) throw new Error("acp_connection_limit")
        document.entries.splice(oldest, 1)
      }
      if (Buffer.byteLength(`${JSON.stringify(document, null, 2)}\n`, "utf8") > ACP_STORE_MAX_BYTES) throw new Error("acp_configuration_too_large")
      writeJsonFileAtomicSync(file, document)
      return result
    } })
  }
  function add(input: z.input<typeof create>): CodevalancheDesktopAcpConnection {
    const value = create.parse(input)
    const fingerprint = value.requestFingerprint ?? createHash("sha256").update(JSON.stringify(value)).digest("hex")
    return mutate(document => {
      const existing = document.entries.find(entry => entry.requestId === value.requestId)
      if (existing) {
        if (existing.detached) throw new Error("acp_connection_removed")
        if (existing.requestFingerprint !== fingerprint) throw new Error("acp_request_conflict")
        return existing
      }
      const entry = connection.parse({ ...value, schemaVersion: 1, connectionId: "cvconn_" + randomUUID(), requestFingerprint: fingerprint,
        revision: 1, enabledForNewRuns: true, state: "pending", launch: null, installation: null, probe: null, error: null })
      document.entries.push(entry)
      return entry
    })
  }
  function update(connectionId: string, expectedRevision: number, change: z.input<typeof patch>): CodevalancheDesktopAcpConnection {
    const next = patch.parse(change)
    return mutate(document => {
      const index = document.entries.findIndex(entry => entry.connectionId === connectionId), current = document.entries[index]
      if (!current || current.detached || current.revision !== expectedRevision) throw new Error("acp_configuration_changed")
      const updated = connection.parse({ ...current, ...next, revision: current.revision + 1 })
      document.entries[index] = updated
      return updated
    })
  }
  function remove(connectionId: string, expectedRevision: number): CodevalancheDesktopAcpConnection {
    return mutate(document => {
      const index = document.entries.findIndex(entry => entry.connectionId === connectionId), current = document.entries[index]
      if (!current || current.detached || current.revision !== expectedRevision) throw new Error("acp_configuration_changed")
      // A tombstone only: the launch command, arguments, environment and probe
      // observations of a removed connection are not kept on disk.
      const detached = connection.parse({ ...current, detached: true, enabledForNewRuns: false, launch: null, installation: null, probe: null,
        revision: current.revision + 1 })
      document.entries[index] = detached
      return detached
    })
  }
  // "installing" is written before the agent process starts and cleared only by
  // the same in-process promise, so a quit, crash or update restart left the row
  // busy forever (every Verify, Sign in and Setup refused acp_configuration_busy).
  // The first open in a process happens before this process can start any setup,
  // so every "installing" row seen then belongs to an earlier process.
  const sweptRoots = ((globalThis as Record<symbol, unknown>)[ACP_INTERRUPTED_SWEEP] ??= new Set<string>()) as Set<string>
  if (!sweptRoots.has(root)) {
    sweptRoots.add(root)
    try {
      if (read().entries.some(entry => entry.state === "installing" && !entry.detached)) {
        mutate(document => {
          document.entries = document.entries.map(entry => entry.state === "installing" && !entry.detached
            ? connection.parse({ ...entry, state: "failed", error: "acp_setup_interrupted", revision: entry.revision + 1 })
            : entry)
        })
      }
    } catch {
      sweptRoots.delete(root)
    }
  }
  return { list: () => read().entries.filter(entry => !entry.detached), create: add, update, remove,
    get: (connectionId: string) => read().entries.find(entry => entry.connectionId === connectionId && !entry.detached) ?? null }
}
