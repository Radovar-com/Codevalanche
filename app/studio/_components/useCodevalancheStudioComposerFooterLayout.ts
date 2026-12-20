"use client"

import { useEffect, useRef, useState, type RefObject } from "react"
import {
  resolveCodevalancheStudioComposerResponsiveLayout,
  type CodevalancheStudioComposerResponsiveLayout,
} from "./codevalancheStudioComposerResponsiveModel"

export type CodevalancheStudioComposerFooterLayout = CodevalancheStudioComposerResponsiveLayout

function resolveComposerFooterLayout(width: number): CodevalancheStudioComposerFooterLayout {
  return resolveCodevalancheStudioComposerResponsiveLayout(width)
}

export function useCodevalancheStudioComposerFooterLayout(): {
  composerFormRef: RefObject<HTMLFormElement | null>
  composerFooterLayout: CodevalancheStudioComposerFooterLayout
} {
  const composerFormRef = useRef<HTMLFormElement | null>(null)
  const [composerFooterLayout, setComposerFooterLayout] = useState<CodevalancheStudioComposerFooterLayout>("expanded")

  useEffect(() => {
    const composerForm = composerFormRef.current
    if (!composerForm || typeof ResizeObserver === "undefined") {
      return
    }

    const publishWidth = (width: number) => {
      const next = resolveComposerFooterLayout(width)
      setComposerFooterLayout((current) => current === next ? current : next)
    }

    // The observer is the trigger; the form's own clientWidth is the single
    // measure. One trailing confirm frame re-reads the settled width because
    // the browser may drop the final ResizeObserver notification of a burst
    // (observed live during the animated shell-grid transition). The frame is
    // bounded: at most one is pending, a re-publish cannot resize the form,
    // and unmount cancels it.
    let confirmFrame: number | null = null
    const publishAndConfirm = () => {
      publishWidth(composerForm.clientWidth)
      if (confirmFrame !== null) {
        window.cancelAnimationFrame(confirmFrame)
      }
      confirmFrame = window.requestAnimationFrame(() => {
        confirmFrame = null
        publishWidth(composerForm.clientWidth)
      })
    }

    publishAndConfirm()

    let observer: ResizeObserver | null = null
    try {
      observer = new ResizeObserver(() => {
        publishAndConfirm()
      })
      observer.observe(composerForm)
    } catch {
      observer?.disconnect()
      return
    }

    return () => {
      if (confirmFrame !== null) {
        window.cancelAnimationFrame(confirmFrame)
      }
      observer?.disconnect()
    }
  }, [])

  return { composerFormRef, composerFooterLayout }
}
