import type { ProjectSidebarCard, ProjectSidebarGroupId } from "./codevalancheStudioProjectSidebarGroupsModel.ts"

/**
 * Tasks keep their place while the person works (Maintainer, 13 Nov 2026: "tasks jump between
 * groups with every approval"). Between each card's live group and the group it is DRAWN in
 * sits a settle layer: while the pointer is over the sidebar, or the person acted in it in the
 * last few seconds, the drawn group and order stay frozen; the row's own status (icon, text)
 * stays live. Once the pointer has left and the sidebar has been calm for SETTLE_MS, the list
 * regroups once. A status that flips and flips back inside the freeze never moves the row.
 * New cards join the end of their live group; vanished cards leave. Pure, so it is unit-tested.
 */
export const PROJECT_SIDEBAR_SETTLE_MS = 4000
/** The soft move when the list regroups; none under prefers-reduced-motion. */
export const PROJECT_SIDEBAR_REGROUP_MS = 200

type ProjectSidebarPlacement = { readonly group: ProjectSidebarGroupId; readonly closed: boolean }
export type ProjectSidebarHeldLayout = { readonly order: readonly string[]; readonly placement: Readonly<Record<string, ProjectSidebarPlacement>> }

function liveProjectSidebarLayout(cards: readonly ProjectSidebarCard<string>[]): ProjectSidebarHeldLayout {
  const placement: Record<string, ProjectSidebarPlacement> = {}
  for (const card of cards) placement[card.item] = { group: card.group, closed: card.closed }
  return { order: cards.map(card => card.item), placement }
}

/** The layout to draw: the live one when calm, else the held one with new cards appended and vanished ones dropped. */
export function settleProjectSidebarLayout(held: ProjectSidebarHeldLayout | null, cards: readonly ProjectSidebarCard<string>[], frozen: boolean): ProjectSidebarHeldLayout {
  if (!frozen || !held) return liveProjectSidebarLayout(cards)
  const live = new Map(cards.map(card => [card.item, card]))
  const order = held.order.filter(id => live.has(id))
  const placement: Record<string, ProjectSidebarPlacement> = {}
  for (const id of order) placement[id] = held.placement[id]!
  for (const card of cards) if (!(card.item in placement)) { order.push(card.item); placement[card.item] = { group: card.group, closed: card.closed } }
  return { order, placement }
}

/** The cards in the drawn order, each in its drawn group (the rest of each card stays live). */
export function applyProjectSidebarLayout<C extends ProjectSidebarCard<string>>(cards: readonly C[], layout: ProjectSidebarHeldLayout): C[] {
  const byId = new Map(cards.map(card => [card.item, card]))
  return layout.order.flatMap(id => {
    const card = byId.get(id), placed = layout.placement[id]
    return card && placed ? [{ ...card, group: placed.group, closed: placed.closed }] : []
  })
}

/** Frozen while the pointer is over the sidebar or the person acted there within SETTLE_MS. */
export function isProjectSidebarFrozen(input: { hovered: boolean; lastActionAt: number | null; now: number; settleMs?: number }): boolean {
  if (input.hovered) return true
  return input.lastActionAt !== null && input.now - input.lastActionAt < (input.settleMs ?? PROJECT_SIDEBAR_SETTLE_MS)
}

/** When the freeze ends if nothing else happens: null while hovered or already calm. */
export function projectSidebarCalmAt(input: { hovered: boolean; lastActionAt: number | null; now: number; settleMs?: number }): number | null {
  if (input.hovered || input.lastActionAt === null) return null
  const at = input.lastActionAt + (input.settleMs ?? PROJECT_SIDEBAR_SETTLE_MS)
  return at > input.now ? at : null
}

/**
 * FLIP for one row after a regroup: the offset to start from so it glides from where it was.
 * Null when it did not move, was not drawn before, or the person asked for reduced motion.
 */
export function projectSidebarRegroupOffset(before: { top: number } | undefined, after: { top: number }, reducedMotion: boolean): number | null {
  if (reducedMotion || !before) return null
  const dy = before.top - after.top
  return Math.abs(dy) < 1 ? null : dy
}
