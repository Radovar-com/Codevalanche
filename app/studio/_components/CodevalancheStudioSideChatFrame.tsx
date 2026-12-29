import type { ReactNode, KeyboardEventHandler } from "react"

/** Shared side conversation frame, without creating a side chat for an agent. */
export function CodevalancheStudioSideChatFrame(input: {
  children: ReactNode
  testId: string
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>
}) {
  return (
    <div data-testid={input.testId} onKeyDown={input.onKeyDown} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {input.children}
    </div>
  )
}
