"use client"

import { createContext, useContext, useMemo, type ReactNode } from "react"

/**
 * ONE READINESS OWNER FOR THE FIRST SURFACE (mandate §12.4).
 *
 * The defect this exists for is ownership, not timing. Before D7 three
 * components each answered a different version of "may the user act yet":
 * `StudioLayoutChrome` made the viewport `inert` from the cover's hold set,
 * `CodevalancheStudioChatPanel` reported `studio.interactive` from the
 * textarea's own `disabled` — which cannot see an `inert` ancestor — and
 * `AgentChatContainer` started the model catalog from a mount that happens
 * while a stored account may still be being re-established. So the app could
 * simultaneously refuse every keystroke, record that it was interactive, and
 * ask a remote catalog on behalf of an identity it was about to replace.
 *
 * The gate publishes one snapshot here and the surfaces below CONSUME it.
 * Nothing in this module decides anything: the decisions are in
 * `codevalancheStudioBootGateModel.ts`, which the node suite imports without a
 * JSX loader.
 *
 * OUTSIDE A PROVIDER the snapshot is fully ready. A surface mounted alone — the
 * standalone settings route, a mounted test, a Storybook-shaped harness — has
 * no boot to wait for, and the default must not turn "no gate" into "never
 * interactive". Same rule as `useCodevalancheStudioBootHold`'s absent register.
 */
export type CodevalancheStudioFirstSurfaceReadiness = {
  /**
   * The session endpoint has answered AND the shell is not still restoring a
   * stored account. The fence for any read taken ON BEHALF OF the identity.
   */
  readonly identityAdmitted: boolean
  /**
   * The surface may take input: not `inert`, not out of the a11y tree, and the
   * identity under it is the one the keystroke will belong to.
   */
  readonly interactive: boolean
  /** The cover is gone from the tree — the boot's picture is complete. */
  readonly revealed: boolean
  /** Bounded id/kind/release trace, measured on the page clock. */
  readonly holdTrace: string
}

const CODEVALANCHE_STUDIO_FIRST_SURFACE_READY: CodevalancheStudioFirstSurfaceReadiness = {
  identityAdmitted: true,
  interactive: true,
  revealed: true,
  holdTrace: "",
}

const CodevalancheStudioFirstSurfaceReadinessContext =
  createContext<CodevalancheStudioFirstSurfaceReadiness>(CODEVALANCHE_STUDIO_FIRST_SURFACE_READY)

export function CodevalancheStudioFirstSurfaceReadinessProvider(input: {
  readonly identityAdmitted: boolean
  readonly interactive: boolean
  readonly revealed: boolean
  readonly holdTrace: string
  readonly children: ReactNode
}) {
  const value = useMemo<CodevalancheStudioFirstSurfaceReadiness>(
    () => ({
      identityAdmitted: input.identityAdmitted,
      interactive: input.interactive,
      revealed: input.revealed,
      holdTrace: input.holdTrace,
    }),
    [input.holdTrace, input.identityAdmitted, input.interactive, input.revealed],
  )
  return (
    <CodevalancheStudioFirstSurfaceReadinessContext.Provider value={value}>
      {input.children}
    </CodevalancheStudioFirstSurfaceReadinessContext.Provider>
  )
}

export function useCodevalancheStudioFirstSurfaceReadiness(): CodevalancheStudioFirstSurfaceReadiness {
  return useContext(CodevalancheStudioFirstSurfaceReadinessContext)
}
