"use client"

import { createContext, PureComponent, type ComponentType } from "react"
import type { ArcadeBinding } from "./CodevalancheArcadeAgent"

export const ArcadeChatBinding = createContext<(() => ArcadeBinding) | null>(null)
let Agent: ComponentType | null = null
const mounts = new Set<ArcadeAgentSlot>()

// The lazy bridge injects the consumer for the lifetime of its subscription.
// No imports from the agent runtime and no projection reads while closed.
export function setArcadeSlot(component: ComponentType | null) {
  Agent = component
  for (const slot of mounts) slot.forceUpdate()
}

export class ArcadeAgentSlot extends PureComponent {
  override componentDidMount() {
    mounts.add(this)
    if (Agent) this.forceUpdate()
  }
  override componentWillUnmount() { mounts.delete(this) }
  override render() { return Agent ? <Agent /> : null }
}
