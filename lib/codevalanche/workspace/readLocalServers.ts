import { z } from "zod"
import { fileReply } from "../../generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { keepExtras } from "../../core/keepExtras.ts"
import { unknownRows } from "../../core/replyRows.ts"
import {
  LocalAddress, LocalInventory, localInventoryStatus, LocalLaunchServer, LocalServerProcess,
  localReachability, LocalReachabilityObservation, LocalReachabilityRefusal,
} from "../../generated/contracts/workspace-routes/local-server-reads.ts"
import { parseCodevalancheLocalBrowserReachabilityTarget } from "../browser/codevalancheLocalBrowserReachability.ts"

const id = z.string().refine(value => value.trim().length > 0)
const ok = { ok: z.literal(true), error: z.never().optional() }
const inventory = keepExtras(LocalInventory.partial({ generatedAt: true }).extend({
  ...ok, servers: unknownRows, launchServers: z.unknown().optional(),
}))
const address = keepExtras(LocalAddress.extend({ host: id })).refine(item =>
  parseCodevalancheLocalBrowserReachabilityTarget(item.url)?.port === item.port)
const processRow = keepExtras(LocalServerProcess.partial({ args: true, pid: true }).extend({
  id, workspaceId: id.optional(), ports: unknownRows, addresses: unknownRows,
}))
const launch = keepExtras(LocalLaunchServer.extend({ id })).refine(item =>
  parseCodevalancheLocalBrowserReachabilityTarget(item.url)?.port === item.port)
// What such a row may carry besides, and must never pass on.
type DeclaredServer = z.infer<typeof launch> & { command?: never; processName?: never }
const port = LocalAddress.shape.port.positive()

export function readLocalServers(value: unknown, workspaceId: string, status: number = localInventoryStatus) {
  if (status !== localInventoryStatus) return null
  const reply = inventory.safeParse(value).data
  if (!reply) return null
  const declarations = unknownRows.safeParse(reply.launchServers).data
  let incomplete = reply.launchServers !== undefined && !declarations
  const servers = reply.servers.flatMap(raw => {
    const row = processRow.safeParse(raw).data
    if (!row) {
      incomplete = true
      return []
    }
    if (row.workspaceId && row.workspaceId !== workspaceId) return []
    const ports = row.ports.flatMap(item => {
      const parsed = port.safeParse(item).data
      if (parsed === undefined) incomplete = true
      return parsed === undefined ? [] : [parsed]
    })
    const addresses = row.addresses.flatMap(item => {
      const parsed = address.safeParse(item).data
      if (parsed && ports.includes(parsed.port)) return [parsed]
      incomplete = true
      return []
    })
    if (!ports.length || (row.addresses.length && !addresses.length)) {
      incomplete = true
      return []
    }
    return [{ ...row, ports, addresses }]
  })
  const launchServers = (declarations ?? []).flatMap(raw => {
    const row: DeclaredServer | undefined = launch.safeParse(raw).data
    if (!row) {
      incomplete = true
      return []
    }
    delete row.command
    delete row.processName
    return [row]
  })
  if (incomplete && !servers.length && !launchServers.length) return null
  return { ...reply, servers, launchServers, incomplete }
}

const reachability = LocalReachabilityObservation.extend({
  error: z.never().optional(), code: z.never().optional(),
  // Older hosts supply only a name. Missing process details cannot negate the observation.
  process: LocalReachabilityObservation.shape.process.unwrap().pick({ name: true }).optional().catch(undefined),
})

export function readServerObservation(value: unknown, origin: string, status: number = localReachability.observed) {
  if (status === localReachability.observed) {
    const reply = reachability.safeParse(value).data
    if (reply?.origin === origin) return { kind: "observed", observation: reply } as const
  } else {
    if (status === 404 || status === 405 || status === 501) return { kind: "unavailable" } as const
    const reply = LocalReachabilityRefusal.safeParse(value).data
    if (status === localReachability.refused.status && reply?.error === localReachability.refused.error) {
      return { kind: "refused", error: reply.error } as const
    }
    if (status === localReachability.unavailable.status && reply?.error === localReachability.unavailable.error) {
      return { kind: "unavailable", error: reply.error } as const
    }
  }
  return { kind: "invalid" } as const
}

// Older hosts send the text alone.
const content = fileReply.Text.body.partial({ ok: true, path: true }).extend({ error: z.never().optional() })

export function readServerDeclarationText(value: unknown, path: string) {
  const reply = content.safeParse(value).data
  return reply && (reply.path === undefined || reply.path === path) ? reply.content : null
}
