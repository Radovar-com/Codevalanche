import type { ReactNode } from "react"
import { ARCADE_NAME } from "../localization/arcade/names.ts"

/** A game in the conversation, shown as its written source: the phone page cannot play it. */
export default function BrowserRemoteArcadeMessage({ children }: { children: ReactNode }) {
  return <details><summary>{ARCADE_NAME}</summary>{children}</details>
}
