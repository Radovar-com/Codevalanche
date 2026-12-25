import type { PointerEvent, PointerEventHandler } from "react"

type ItemPointerProps = {
  onPointerMove?: PointerEventHandler<HTMLDivElement>
  onPointerLeave?: PointerEventHandler<HTMLDivElement>
}

/**
 * Radix moves the focus to a menu whenever the pointer moves over or leaves one
 * of its items, also while the chosen menu is only fading out. A dialog that the
 * choice opened ("Rename chat") then lost the keyboard to the closing menu.
 * Spread after the item's own props: a closing menu no longer takes the focus.
 */
export function closingMenuPointerProps(props: ItemPointerProps): ItemPointerProps {
  const unlessClosing = (own?: PointerEventHandler<HTMLDivElement>) => (event: PointerEvent<HTMLDivElement>) => {
    own?.(event)
    if (event.currentTarget.closest("[role=menu]")?.getAttribute("data-state") === "closed") event.preventDefault()
  }
  return { onPointerMove: unlessClosing(props.onPointerMove), onPointerLeave: unlessClosing(props.onPointerLeave) }
}
