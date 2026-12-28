"use client"

import { lazy, Suspense, type ReactNode } from "react"
import { useCompanionArcadeEntry } from "./codevalancheArcadeEntry.ts"

// The first screen gets neither: the launcher arrives after it, and the games only when Arcade opens.
const Launcher = lazy(async () => ({default:(await import("./CodevalancheArcadeLauncher")).CodevalancheArcadeLauncher}))
const Action = lazy(() => import("./CodevalancheArcadeBreak"))

export function CodevalancheArcadeLauncher(){
  return <Suspense><Launcher/></Suspense>
}
function Suggestion(){
  return useCompanionArcadeEntry() ? <Suspense><Action/></Suspense> : null
}
export function CodevalancheArcadeBreak({children,elapsedMs=0}:{children:ReactNode;elapsedMs?:number}){
  return <div className="contents cv-arcade-status">
    {children}{elapsedMs>25000 && Number.isFinite(elapsedMs) && <Suggestion/>}
  </div>
}
