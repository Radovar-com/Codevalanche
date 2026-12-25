let release: (() => void) | null = null

/**
 * A press on a card whose board leaves at once: the rest of a double click, and a press made before the window drew the
 * change, were aimed at the card, never at what stands in its place. They do nothing; the next press is the owner's again.
 * Called from the card's own click; one from the keyboard has no such rest.
 */
export function ignoreCodevalancheStudioPressesMeantForCard(click: { detail: number }): void {
  release?.()
  if (click.detail === 0) return
  let drawnAt = Infinity, meantForCard = false
  // The second frame starts only after the first one, which has the change in it, was drawn.
  requestAnimationFrame(() => requestAnimationFrame(() => { drawnAt = performance.now() }))
  const onPress = (event: MouseEvent) => {
    meantForCard = event.detail > 1 || event.timeStamp < drawnAt
    if (!meantForCard) return release?.()
    event.preventDefault()
    event.stopPropagation()
  }
  const onClick = (event: MouseEvent) => {
    if (event.detail === 0 || !meantForCard) return
    event.preventDefault()
    event.stopPropagation()
  }
  window.addEventListener("mousedown", onPress, true)
  window.addEventListener("click", onClick, true)
  window.addEventListener("dblclick", onClick, true)
  release = () => {
    window.removeEventListener("mousedown", onPress, true)
    window.removeEventListener("click", onClick, true)
    window.removeEventListener("dblclick", onClick, true)
    release = null
  }
}
