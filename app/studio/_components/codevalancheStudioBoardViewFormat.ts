// What is kept under one key: the view of each board and the order of the left bar's sections.
// Reading, writing and listening are in codevalancheStudioBoardViewPreference.ts.

export type CodevalancheStudioBoardPage = "projects" | "missions"
export type CodevalancheStudioBoardView = "grid" | "list"
type CodevalancheStudioBoardViews = Readonly<Record<CodevalancheStudioBoardPage, CodevalancheStudioBoardView>>

/** What each page shows before anyone chose: as it was before this was remembered. */
export const CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS: CodevalancheStudioBoardViews = { projects: "grid", missions: "list" }

const PAGES = Object.keys(CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS) as CodevalancheStudioBoardPage[]

function isView(value: unknown): value is CodevalancheStudioBoardView {
  return value === "grid" || value === "list"
}

function parseRecord(raw: string | null): Readonly<Record<string, unknown>> {
  let parsed: unknown = null
  try { parsed = raw ? JSON.parse(raw) : null } catch { parsed = null }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}

/** Tolerant: anything unreadable for a page is that page's default. */
export function parseCodevalancheStudioBoardViews(raw: string | null): CodevalancheStudioBoardViews {
  const record = parseRecord(raw)
  const views: Record<CodevalancheStudioBoardPage, CodevalancheStudioBoardView> = { ...CODEVALANCHE_STUDIO_BOARD_VIEW_DEFAULTS }
  for (const page of PAGES) {
    const value = Object.hasOwn(record, page) ? record[page] : undefined
    if (isView(value)) views[page] = value
  }
  return views
}

/** The sections of the left bar, in the order they come in. */
export const CODEVALANCHE_STUDIO_RAIL_SECTIONS = ["projects", "conversations", "pages", "arcade", "automations"] as const
export type CodevalancheStudioRailSection = (typeof CODEVALANCHE_STUDIO_RAIL_SECTIONS)[number]

/** Every section exactly once: an unknown one is left out, a new one stands after the section it follows by default. */
export function parseCodevalancheStudioRailOrder(raw: string | null): readonly CodevalancheStudioRailSection[] {
  const { rail } = parseRecord(raw)
  const order = Array.isArray(rail) ? CODEVALANCHE_STUDIO_RAIL_SECTIONS.filter(id => rail.includes(id)).sort((a, b) => rail.indexOf(a) - rail.indexOf(b)) : []
  if (!order.length) return CODEVALANCHE_STUDIO_RAIL_SECTIONS
  CODEVALANCHE_STUDIO_RAIL_SECTIONS.forEach((id, index) => {
    if (!order.includes(id)) order.splice(index ? order.indexOf(CODEVALANCHE_STUDIO_RAIL_SECTIONS[index - 1]) + 1 : 0, 0, id)
  })
  return order
}

export function withCodevalancheStudioBoardView(
  views: CodevalancheStudioBoardViews, page: CodevalancheStudioBoardPage, view: CodevalancheStudioBoardView,
): CodevalancheStudioBoardViews {
  return { ...views, [page]: view }
}

/** The default order is not written: a later default then reaches whoever never chose one. */
export function serializeCodevalancheStudioBoardViews(views: CodevalancheStudioBoardViews, order: readonly CodevalancheStudioRailSection[] = CODEVALANCHE_STUDIO_RAIL_SECTIONS): string {
  return JSON.stringify({ ...Object.fromEntries(PAGES.map((page) => [page, views[page]])),
    ...(order.join() === CODEVALANCHE_STUDIO_RAIL_SECTIONS.join() ? {} : { rail: order }) })
}
