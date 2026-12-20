"use client"

import { raisePortalOverlayAboveOpener } from "@/lib/ui/overlay-stack"

import {useCallback,type Ref} from "react"
import {useComposedRefs} from "@radix-ui/react-compose-refs"

/** Establish the closed CSS endpoint once; transitions then reverse naturally.
 * Radix still owns mount/unmount through the nonvisual presence animations.
 * No frame loop, React animation state, or delayed action is introduced.
 */
export function useSurfaceMotionRef<T extends HTMLElement>(externalRef?:Ref<T>) {
  const motionRef=useCallback((node:T|null)=>{
    if(!node || node.hasAttribute("data-cv-motion-ready"))return
    raisePortalOverlayAboveOpener(node)
    void node.getBoundingClientRect()
    node.setAttribute("data-cv-motion-ready","")
  },[])
  return useComposedRefs(motionRef,externalRef)
}
