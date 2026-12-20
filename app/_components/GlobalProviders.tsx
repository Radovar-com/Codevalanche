"use client"

import type React from "react"
import { Suspense, useEffect } from "react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

interface GlobalProvidersProps {
  children: React.ReactNode
}

function LoadingFallback() {
  return (
    <div className="flex h-screen items-center justify-center bg-[var(--ui-bg-page)]">
      <div className="text-[var(--ui-text-muted)]">{studioT("studio.core.loading")}</div>
    </div>
  )
}

export function GlobalProviders({ children }: GlobalProvidersProps) {
  useEffect(() => {
    const sync = () => {
      document.documentElement.toggleAttribute("data-codevalanche-hidden", document.visibilityState === "hidden")
    }
    sync()
    document.addEventListener("visibilitychange", sync)
    return () => {
      document.removeEventListener("visibilitychange", sync)
      document.documentElement.removeAttribute("data-codevalanche-hidden")
    }
  }, [])
  return (
    <Suspense fallback={<LoadingFallback />}>
      <TooltipProvider>
        {children}
      </TooltipProvider>
    </Suspense>
  )
}
