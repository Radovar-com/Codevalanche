import { z } from "zod"
import {
  ConnectorToolList, PluginRefusal, pluginStatus, PluginCatalogRow, PluginHarness, PluginKind, PluginLaunch, PluginOperation, PluginRegistry, PluginRow, pluginNameUnits,
} from "../../generated/contracts/workspace-routes/plugin-reads.ts"

// Distinguish a public refusal from a malformed or absent HTTP reply before
// mapping it to the existing nullable UI APIs.
async function pluginAnswer(response: Response) {
  if (!response || response.status === 0) return { kind: "unavailable" } as const
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const refusal = PluginRefusal.safeParse(body).data
    return refusal ? { kind: "refused", error: refusal.error } as const : { kind: "invalid" } as const
  }
  if (response.status !== undefined && response.status !== pluginStatus) return { kind: "invalid" } as const
  return { kind: "ok", body } as const
}

// An imported server keeps the name its tool saved, and that name is part of the id: a space at
// its end is not damage.
const id = z.string().refine(value => value.trim().length > 0)
const savedServer = z.object({ id })

// Never choose a winner when the same identity was sent twice, even if one row was broken.
function unique<T extends { id: string }>(input: unknown[], schema: z.ZodType<T>) {
  const valid = new Map<string, T>()
  const seen = new Set<string>()
  for (const raw of input) {
    const key = savedServer.safeParse(raw).data?.id
    if (!key) continue
    if (seen.has(key)) { valid.delete(key); continue }
    seen.add(key)
    const row = schema.safeParse(raw)
    if (row.success) valid.set(key, row.data)
  }
  return [...valid.values()]
}

// Older composer snapshots include only the selected launch plan and a public MCP marker.
const launchReference = z.object({
  id: PluginRow.shape.id, kind: PluginKind, name: PluginRow.shape.name, effectiveEnabled: PluginRow.shape.effectiveEnabled, harnesses: z.array(PluginHarness),
  mcp: z.object({}).nullish(), startupProblem: z.enum(["failed", "needs_sign_in"]).nullish(),
})
const directory = z.object({
  ok: z.literal(true), error: z.never().optional(), code: z.never().optional(), workspaceId: id,
  registry: z.object({ entries: z.array(z.unknown()) }), launch: z.object({ codex: z.unknown().optional(), claudeCode: z.unknown().optional() }),
  connectors: z.object({ items: z.array(z.unknown()) }).optional(),
})

export async function readPluginReferences(response: Response, workspaceId: string, harness: "codex" | "claude-code") {
  const result = await pluginAnswer(response)
  if (result.kind !== "ok") return null
  const data = directory.safeParse(result.body).data
  if (!data || data.workspaceId !== workspaceId) return null
  const plan = PluginLaunch.safeParse(harness === "codex" ? data.launch.codex : data.launch.claudeCode).data
  if (!plan || (plan.harness && plan.harness !== harness)) return null
  const rows = unique(data.registry.entries, launchReference)
  const enabled = new Set(plan.enabledEntryIds)
  const blocked = new Set<string>()
  const seen = new Set<string>()
  let incomplete = rows.length !== data.registry.entries.length
  for (const raw of data.connectors?.items ?? []) {
    const item = z.object({ entryId: id, state: z.unknown() }).safeParse(raw).data
    if (!item) return null
    if (seen.has(item.entryId) || (item.state !== "connected" && item.state !== "needs_sign_in")) incomplete = true
    if (seen.has(item.entryId) || item.state !== "connected") blocked.add(item.entryId)
    seen.add(item.entryId)
  }
  const names = new Set<string>()
  for (const row of rows) {
    if (!enabled.has(row.id) || blocked.has(row.id) || !row.effectiveEnabled || row.kind !== "mcp" ||
        row.startupProblem || !row.harnesses.includes(harness)) continue
    if (!row.mcp || !/^[\p{L}\p{M}\p{N}_.-][\p{L}\p{M}\p{N}_. -]{0,79}$/u.test(row.name)) { incomplete = true; continue }
    names.add(row.name)
  }
  return { names: [...names].sort(), incomplete }
}

function snapshot(body: unknown, workspaceId: string | null) {
  const data = PluginRegistry.safeParse(body).data
  if (!data || data.workspaceId !== workspaceId) return null
  const entries = unique(data.registry.entries, PluginRow)
  const catalog = unique(data.catalog, PluginCatalogRow)
  const incomplete = entries.length !== data.registry.entries.length || catalog.length !== data.catalog.length
  return { incomplete, snapshot: { ...data, registry: { ...data.registry, entries }, catalog } }
}

export async function readPluginRegistry(response: Response, workspaceId: string | null) {
  const result = await pluginAnswer(response)
  return result.kind === "ok" ? snapshot(result.body, workspaceId) : null
}

type PluginSnapshot = NonNullable<ReturnType<typeof snapshot>>["snapshot"]
export function isPluginRegistryAction(action: unknown) {
  return PluginOperation.safeParse(action).success
}

function createdName(name: string) {
  let short = ""
  for (const char of name.trim()) {
    if (short.length + char.length > pluginNameUnits) break
    short += char
  }
  // A limit that falls on a space leaves no space at the end, as in the registry.
  return short.trimEnd()
}

function confirms(result: PluginSnapshot, body: Record<string, unknown>) {
  const { entries, imports, claudeMcpAuthority } = result.registry
  const { entryId, imported, undoneImport, codexAvailable } = result
  const action = body.action
  if ((entryId !== undefined) !== (action === "add_mcp" || action === "install_catalog") ||
      (imported !== undefined) !== (action === "import") || (undoneImport !== undefined) !== (action === "undo_import") ||
      (codexAvailable !== undefined) !== (action === "check_codex_plugins")) return false
  switch (action) {
    case "set_enabled": {
      const row = entries.find(item => item.id === body.entryId)
      if (!row || row.kind === "builtin" || typeof body.enabled !== "boolean") return false
      return body.scope === "workspace"
        ? !!result.workspaceId && row.effectiveEnabled === body.enabled && row.workspaceOverride === (row.enabled === body.enabled ? null : body.enabled)
        : row.enabled === body.enabled
    }
    case "remove":
      return typeof body.entryId === "string" && !!body.entryId && !entries.some(row => row.id === body.entryId) &&
        !result.catalog.some(item => item.matchedEntryIds.some(key => key === body.entryId))
    case "add_mcp":
      return entries.some(row => row.id === entryId && row.kind === "mcp" && row.origin === "user" && row.catalogId === null && row.enabled &&
        typeof body.name === "string" && row.name === createdName(body.name))
    case "install_catalog": {
      const kind = result.catalog.find(item => item.id === body.catalogId && !!entryId && item.matchedEntryIds.includes(entryId))?.installKind
      const row = entries.find(item => item.id === entryId)
      if (kind === "mcp-http") return row?.kind === "mcp" && row.origin === "catalog" && row.catalogId === body.catalogId && row.mcp?.type === "http"
      // A marketplace plugin is installed by its own tool, then adopted from that tool's registry.
      const owner = kind === "claude-plugin" ? "claude-code" : kind === "codex-plugin" ? "codex" : null
      return !!owner && row?.kind === "plugin" && row.origin === owner
    }
    case "import": {
      const sources = body.source === "all" ? ["claude-code", "codex"] : [body.source]
      return !!imported && Object.keys(imported).length === sources.length &&
        sources.every(key => (key === "codex" || key === "claude-code") && Object.hasOwn(imported, key) &&
          !!imports[key === "codex" ? "codex" : "claudeCode"])
    }
    case "undo_import":
      return !claudeMcpAuthority && imports.codex === null && imports.claudeCode === null &&
        entries.every(row => row.origin !== "codex" && row.origin !== "claude-code")
    case "check_codex_plugins": return !!codexAvailable
    default: return false
  }
}

export async function readPluginReceipt(response: Response, workspaceId: string | null, body: Record<string, unknown>) {
  const receipt = await pluginAnswer(response)
  if (receipt.kind !== "ok") return { ok: false as const, error: receipt.kind === "refused" ? receipt.error : undefined }
  const raw = receipt.body
  const result = snapshot(raw, workspaceId)
  if (!result || result.incomplete || ("workspaceId" in body && body.workspaceId !== workspaceId) || !confirms(result.snapshot, body) ||
      (raw && typeof raw === "object" && "action" in raw && raw.action !== body.action)) {
    return { ok: false as const, error: undefined }
  }
  return result.snapshot
}

// A non-registry action can still return a refreshed page. Keep refusal
// details separate and never publish an incomplete page over the active one.
export async function readPluginPageAfterAction(response: Response, workspaceId: string | null) {
  const reply = await pluginAnswer(response)
  if (reply.kind !== "ok") return { ok: false as const, error: reply.kind === "refused" ? reply.error : undefined }
  const page = snapshot(reply.body, workspaceId)
  if (!page || page.incomplete) return { ok: false as const, error: undefined }
  const command = z.object({ installCommand: z.string().nullable().optional() }).safeParse(reply.body).data
  return { ...page.snapshot, ...command }
}

export async function readConnectorTools(response: Response) {
  const result = await pluginAnswer(response)
  if (result.kind !== "ok") return result
  const value = ConnectorToolList.safeParse(result.body).data
  return value && value.toolCount === value.tools.length ? { kind: "ok", value } as const : { kind: "invalid" } as const
}
