"use client"

import { ComputerUseScreenGlow } from "@/components/ui/computer-use-presence"

import { useTransparentPresenceWindow } from "../computer-use-bar/presenceWindow"

/**
 * CU-PRESENCE-26n: the light along one screen's edges while an agent controls
 * the computer. The desktop shell opens this page in a click-through window
 * over the whole screen and leaves it out of screenshots
 * (`window/computer_use_presence.rs`).
 */
export default function CodevalancheComputerUseGlowPage() {
  useTransparentPresenceWindow()
  return <ComputerUseScreenGlow />
}
