import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { z } from "zod"
import { readCodevalancheProjectsResponseError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { assertProjectsSettingsAuthorization } from "./codevalancheStudioProjectsSettingsModel.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

const text = z.string().min(1).max(1024)
const ResourceRow = z.object({
  candidateRef: text,
  // Claude Code can name a model with an empty text: the row then shows its id.
  model: z.object({ id: text, label: z.string().max(1024) }).transform(model => ({ ...model, label: model.label.trim() || model.id })),
  execution: z.object({ harnessId: text }),
  availability: z.enum(["ready", "limited", "blocked", "stale", "unknown"]),
  quota: z.object({ status: z.enum(["known", "unknown", "stale"]), value: z.number().finite().optional(), unit: text.optional() }),
  workerDispatch: z.object({ allowed: z.boolean(), basis: z.enum(["implemented_experimental", "blocked", "unknown"]),
    liveQualification: z.enum(["verified", "unqualified"]) }),
})
const Inventory = z.object({ inventoryRevision: text, resources: z.array(ResourceRow).max(50), nextCursor: text.optional() })
export type CodevalancheProjectsResourceInventory = z.infer<typeof Inventory>
export class CodevalancheProjectsResourceInventoryChanged extends Error {
  constructor() { super("projects_resource_inventory_changed"); this.name = "CodevalancheProjectsResourceInventoryChanged" }
}

/** This reader consumes the same canonical inventory as MCP; it supplies no source run or execution controls. */
export async function fetchCodevalancheStudioProjectResources(input: {
  workspaceId: string; page?: { inventoryRevision: string; cursor: string }; signal: AbortSignal
}): Promise<CodevalancheProjectsResourceInventory> {
  const query = new URLSearchParams({ resources: "1", ...input.page })
  const response = await requestRouteWithin(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects", input.workspaceId)}?${query}`, {
    cache: "no-store", credentials: "same-origin", signal: input.signal,
  })
  assertProjectsSettingsAuthorization(response)
  const payload: unknown = await response.json()
  if (payload && typeof payload === "object" && ("error" in payload && payload.error === "projects_resource_inventory_stale"
    || "code" in payload && payload.code === "projects_resource_inventory_stale")) throw new CodevalancheProjectsResourceInventoryChanged()
  if (!response.ok || !payload || typeof payload !== "object" || !("ok" in payload) || payload.ok !== true
    || !("resourceInventory" in payload)) throw readCodevalancheProjectsResponseError(payload, "projects_resource_read_failed")
  const inventory = Inventory.parse(payload.resourceInventory)
  if (new Set(inventory.resources.map(row => row.candidateRef)).size !== inventory.resources.length
    || inventory.nextCursor && !inventory.resources.length) throw new CodevalancheStudioError("projects_resource_inventory_invalid")
  return inventory
}

/** Never combine pages from different revisions or let a repeated cursor/row manufacture progress. */
export function appendCodevalancheStudioProjectResources(
  previous: CodevalancheProjectsResourceInventory | null, next: CodevalancheProjectsResourceInventory,
): CodevalancheProjectsResourceInventory {
  if (!previous) return next
  if (previous.inventoryRevision !== next.inventoryRevision) throw new CodevalancheProjectsResourceInventoryChanged()
  const known = new Set(previous.resources.map(row => row.candidateRef))
  if (next.resources.some(row => known.has(row.candidateRef)) || next.nextCursor && next.nextCursor === previous.nextCursor) {
    throw new CodevalancheStudioError("projects_resource_inventory_invalid")
  }
  return { ...next, resources: [...previous.resources, ...next.resources] }
}
