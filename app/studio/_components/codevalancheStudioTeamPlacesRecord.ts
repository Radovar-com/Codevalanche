import { CODEVALANCHE_STUDIO_TEAM_SECTIONS, type TeamFilter } from "./codevalancheStudioTeamModel.ts"

/** How the places of each project's panel are written down (`codevalancheStudioTeamPlace.ts`). */
const CODEVALANCHE_STUDIO_TEAM_PLACES_MAX = 50

export type TeamDestination = "threads" | "results" | "context"
export type TeamPlace = { destination: TeamDestination; filter: TeamFilter; top: number; row: string | null
  /** The thread open in the panel; absent while the list is. */
  thread?: { conversationId: string; title: string } }
const STATES = new Set<unknown>(["all", "stopped", ...CODEVALANCHE_STUDIO_TEAM_SECTIONS])

/** Tolerant: what cannot be read is the default place. */
export function parseCodevalancheStudioTeamPlaces(raw: string | null): Map<string, TeamPlace> {
  let parsed: unknown = null
  try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = null }
  const places = new Map<string, TeamPlace>()
  for (const entry of Array.isArray(parsed) ? parsed.slice(-CODEVALANCHE_STUDIO_TEAM_PLACES_MAX) : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") continue
    const value = entry[1] as Record<string, unknown>
    const thread = value.thread as { conversationId?: unknown; title?: unknown } | null | undefined
    places.set(entry[0], {
      destination: value.destination === "results" || value.destination === "context" ? value.destination : "threads",
      filter: { scope: value.scope === "request" ? "request" : "project", state: STATES.has(value.state) ? value.state as TeamFilter["state"] : "all",
        agent: typeof value.agent === "string" ? value.agent : null, model: typeof value.model === "string" ? value.model : null, query: "" },
      top: typeof value.top === "number" && Number.isFinite(value.top) && value.top > 0 ? Math.round(value.top) : 0,
      row: typeof value.row === "string" ? value.row : null,
      ...(thread && typeof thread.conversationId === "string" && thread.conversationId && typeof thread.title === "string"
        ? { thread: { conversationId: thread.conversationId, title: thread.title } } : {}),
    })
  }
  return places
}

export function serializeCodevalancheStudioTeamPlaces(places: ReadonlyMap<string, TeamPlace>): string {
  return JSON.stringify([...places].slice(-CODEVALANCHE_STUDIO_TEAM_PLACES_MAX).map(([workspaceId, place]) => [workspaceId, {
    destination: place.destination, scope: place.filter.scope, state: place.filter.state, ...(place.filter.agent === null ? {} : { agent: place.filter.agent }), model: place.filter.model, top: place.top, row: place.row,
    ...(place.thread ? { thread: place.thread } : {}) }]))
}
