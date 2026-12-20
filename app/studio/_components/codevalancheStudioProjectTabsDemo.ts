import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"

/**
 * Dev-only tab statuses, for judging the bar in the browser demo
 * (`scripts/bara-figma-demo.mjs`, `?bara-stari=demo`).
 *
 * A running agent or a run parked on a question cannot be seeded on disk, and the
 * demo has no real agents, so these paint the states a tab can show on the demo
 * projects, by name. Behind the same dev-only constant as the UI state override:
 * in a production build the table is unreachable.
 */
const DEMO_STATUSES: Readonly<Record<string, Partial<CodevalancheStudioProjectTabStatus>>> = {
  "Magazin online": { waiting: 3, working: true },
  "Catalog Web": { waiting: 8, working: true },
  "Sample Travel - West": { errors: 1 },
  "garden-demo": { working: true },
  "Release One": { waiting: 2 },
  "Investments": { errors: 2 },
  "Commerce": { working: true },
  "Rulebook": { waiting: 1 },
}

export function resolveCodevalancheStudioProjectTabDemoStatus(projectName: string): CodevalancheStudioProjectTabStatus | null {
  if (process.env.NODE_ENV !== "development") return null
  const status = DEMO_STATUSES[projectName]
  return status ? { waiting: status.waiting ?? 0, errors: status.errors ?? 0, working: status.working ?? false } : null
}
