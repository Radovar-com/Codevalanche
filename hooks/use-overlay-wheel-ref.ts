"use client"

import {useCallback,type Ref} from "react"
import {useComposedRefs} from "@radix-ui/react-compose-refs"

/**
 * THE WHEEL BELONGS TO THE OPEN MENU (owner, 12 Oct 2026).
 *
 * A modal dialog (Settings, Automations, a confirmation) locks scrolling with
 * a listener on `document` that cancels every wheel turn whose target is
 * outside the dialog's own DOM. A non-modal menu opened from inside that
 * dialog is portaled to <body>, so every turn over it was cancelled: its rows
 * below the fold could be reached only by keyboard or search. The turn stops
 * at the menu instead. Only propagation stops, never the default: the menu's
 * own list scrolls natively, and the page behind is still the dialog's lock.
 * Outside a dialog nothing listens above a menu for its wheel, so the menu
 * behaves exactly as before.
 *
 * A listener added twice is added once, so a re-attached ref never doubles it.
 */
export function useOverlayWheelRef<T extends HTMLElement>(externalRef?:Ref<T>) {
  const wheelRef=useCallback((node:T|null)=>{
    if(!node)return
    node.addEventListener("wheel",keepWheelInsideOverlay,{passive:true})
    return ()=>node.removeEventListener("wheel",keepWheelInsideOverlay)
  },[])
  return useComposedRefs(wheelRef,externalRef)
}

function keepWheelInsideOverlay(event:WheelEvent) {
  event.stopPropagation()
}
