/** A portaled child must paint above the window that opened it, even when that window has custom chrome. */
export function raisePortalOverlayAboveOpener(node: HTMLElement): void {
  keepSurfaceAboveItsDim(node)
  const active = document.activeElement
  const owner = active instanceof HTMLElement ? active.closest<HTMLElement>('[role="dialog"], [role="alertdialog"], [role="menu"]') : null
  if (!owner || owner === node || owner.contains(node) || node.contains(owner)) return
  let ownerZ = 0
  for (let ancestor: HTMLElement | null = owner; ancestor; ancestor = ancestor.parentElement) {
    ownerZ = Math.max(ownerZ, Number.parseInt(getComputedStyle(ancestor).zIndex, 10) || 0)
  }
  const ownZ = Number.parseInt(getComputedStyle(node).zIndex, 10) || 50
  const overlay = node.dataset.slot?.endsWith('overlay') === true
  node.style.zIndex = String(Math.max(ownZ, ownerZ + (overlay ? 1 : 2)))
}

/**
 * A menu that opens a dialog closes while the dialog mounts: its dim is raised
 * above the menu, but focus has left the menu before the surface is reached.
 * Left below its own dim, the surface loses every click to it and closes.
 */
function keepSurfaceAboveItsDim(node: HTMLElement): void {
  const dim = node.previousElementSibling
  const slot = dim instanceof HTMLElement ? dim.dataset.slot ?? '' : ''
  if (node.dataset.slot?.endsWith('overlay') === true || !slot.endsWith('overlay')) return
  // Only a dim that was raised (inline) can cover its surface. A surface whose
  // layer is not resolved yet keeps its class layer (50), never 1: a dim left on
  // its stylesheet layer would otherwise paint over the surface it dims.
  const dimZ = Number.parseInt((dim as HTMLElement).style.zIndex, 10) || 0
  if (dimZ === 0) return
  const ownZ = Number.parseInt(getComputedStyle(node).zIndex, 10) || 50
  if (dimZ >= ownZ) node.style.zIndex = String(dimZ + 1)
}
