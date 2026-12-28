import type { ReactNode } from "react"

// Games run in the desktop app. The phone page keeps the status text around them and loads none of them.
export function CodevalancheArcadeLauncher() { return null }
export function CodevalancheArcadeBreak({ children }: { children: ReactNode }) {
  return <div className="contents">{children}</div>
}
