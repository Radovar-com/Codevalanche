/**
 * Dev-only fabricated Studio states, for walking the UI that only exists while
 * a run is live.
 *
 * The persisted half of the transcript can be seeded on disk
 * (scripts/codevalanche-ui-annotation-seed.mts). The other half cannot: the
 * response timeline is projected from the CURRENT run and nothing about a live
 * row, a pending approval, a provider question or a running review is ever
 * written to a ledger. Reproducing those by hand means starting a real run and
 * catching it mid-flight, which is exactly the thing nobody can do on demand.
 *
 * So this module hands AgentChatContainer a fabricated projection for ONE
 * named case, selected by `?__ui=<case>` on the studio URL. The composer, the
 * panel and every row stay the SHIPPED components with their real wiring — a
 * separate gallery that re-mounted them with hand-made props would be a second
 * implementation, and the defects worth finding live in the wiring.
 *
 * FAIL-CLOSED, TWICE. `process.env.NODE_ENV` is inlined into the client bundle
 * at build time, so in a production build the whole catalog is unreachable code
 * behind a constant `false`. The query parameter alone does nothing.
 */
"use client"

import { STUDIO_CONTAINER_ERROR_CODE, StudioContainerError } from "./studioContainerErrors.ts"
import { useContext, useEffect, useState } from "react"
import { CodevalancheStudioCompanionSuppressedContext } from "../codevalancheStudioCompanionSuppression.ts"
import type {
  CodevalancheStudioChatPendingAttachment,
  CodevalancheStudioQueuedPrompt,
} from "../codevalancheStudioChatPanelShared"
import { type CodevalancheStudioUiStateOverride } from "./codevalancheStudioUiStateOverrideFixtures.ts"
import { CODEVALANCHE_STUDIO_UI_STATE_SURFACE_CASES } from "./codevalancheStudioUiStateOverrideSurfaceCases.ts"
import { CODEVALANCHE_STUDIO_UI_STATE_COMPOSER_CASES } from "./codevalancheStudioUiStateOverrideComposerCases.ts"
import { CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES } from "./codevalancheStudioUiStateOverrideRunCases.ts"
export type { CodevalancheStudioUiStateOverride } from "./codevalancheStudioUiStateOverrideFixtures.ts"

export const CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM = "__ui"
/**
 * The one case that is not a fabricated projection: it throws.
 *
 * `app/studio/error.tsx` is the only Studio surface a reader could not reach on
 * demand — it renders when a component throws, and nothing in the app threw on
 * request. A 2026-09-03 UI walk had to verify it by READING THE SOURCE, which
 * is exactly the kind of claim this harness exists to replace. Grep for
 * `__crash`, `forceError` or `throwOnRender` found only comments.
 *
 * So this case makes the container throw during render, which is what a real
 * render failure is, and React routes it to the real error boundary with a real
 * digest. It is fenced by the same dev-only constant as the rest of the catalog
 * — in a production build `resolveCodevalancheStudioUiStateOverride` returns
 * null before the id is ever compared, so this cannot throw in a shipped app.
 */
export const CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE = "recovery-render-crash"

export function isCodevalancheStudioUiStateOverrideEnabled() {
  return process.env.NODE_ENV === "development"
}

const CASES: CodevalancheStudioUiStateOverride[] = [
  ...CODEVALANCHE_STUDIO_UI_STATE_RUN_CASES,
  ...CODEVALANCHE_STUDIO_UI_STATE_COMPOSER_CASES,
  ...CODEVALANCHE_STUDIO_UI_STATE_SURFACE_CASES,
  {
    caseId: CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE,
    label: "Recovery: Studio render failure",
    covers: "app/studio/error.tsx — Try again, Copy diagnostics, Send feedback",
    projection: null,
  }]


export const CODEVALANCHE_STUDIO_UI_STATE_CASES: ReadonlyArray<
  Pick<CodevalancheStudioUiStateOverride, "caseId" | "label" | "covers">
> = CASES.map(({ caseId, label, covers }) => ({ caseId, label, covers }))

/**
 * Resolves the requested case, or null. Null is the answer for every request in
 * a production build, for a missing parameter, and for a name that is not in
 * the catalog — an unknown name must not fall back to a case, because a silent
 * substitution is exactly the kind of thing this harness exists to catch.
 */
export function resolveCodevalancheStudioUiStateOverride(
  search: string | null | undefined,
): CodevalancheStudioUiStateOverride | null {
  if (!isCodevalancheStudioUiStateOverrideEnabled()) return null
  if (!search) return null
  const requested = new URLSearchParams(search).get(CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM)?.trim()
  if (!requested) return null
  return CASES.find((entry) => entry.caseId === requested) ?? null
}

/**
 * Reads the case AFTER mount rather than during render.
 *
 * The server renders no override — it has no query string for a client-only
 * parameter — so resolving during the first client render would make the two
 * trees disagree and React would throw away the server HTML. One effect costs a
 * single extra paint in development and nothing at all anywhere else.
 */
/**
 * Where the CHOSEN case lives, as opposed to where it is written.
 *
 * The query string alone was not enough. Studio restores the conversation it
 * was last on and rewrites the query while doing it, so a reload could bring
 * back a `__ui` from an earlier navigation — the harness would then show a
 * fabricated state nobody had just asked for, which is the one thing a harness
 * for judging real UI must never do. Session storage records the last EXPLICIT
 * choice and wins over whatever the restored URL happens to carry.
 *
 * Session-scoped, not local: a case selected today should not still be selected
 * after the app is reopened tomorrow.
 */
const CODEVALANCHE_STUDIO_UI_STATE_STORAGE_KEY = "codevalanche.dev.uiState"

function readStoredCase(): string | null {
  try {
    return window.sessionStorage.getItem(CODEVALANCHE_STUDIO_UI_STATE_STORAGE_KEY)
  } catch {
    // Private windows and blocked site data throw on access. A harness that
    // crashed the Studio to remember a debug toggle would be a poor trade.
    return null
  }
}

/** Records an explicit choice. The empty string means "back to real state". */
export function storeCodevalancheStudioUiStateCase(caseId: string) {
  try {
    if (caseId) window.sessionStorage.setItem(CODEVALANCHE_STUDIO_UI_STATE_STORAGE_KEY, caseId)
    else window.sessionStorage.removeItem(CODEVALANCHE_STUDIO_UI_STATE_STORAGE_KEY)
  } catch {
    // Same reasoning as the read: the URL still carries the choice for this
    // navigation, so a failure here costs persistence, not the feature.
  }
}

/**
 * The live half of a case.
 *
 * A fabricated state that cannot be touched only shows what a surface looks
 * like, never what it DOES — and reordering, removing and steering are exactly
 * where a queue row earns or loses its design. The real handlers cannot be used
 * for this: they mutate the conversation's actual queue, which under an
 * override is empty, so every click was a no-op that read as a broken control.
 *
 * So a case's rows and chips become local state here, and the container swaps
 * these handlers in for the real ones while an override is active. Nothing
 * reaches the server: this is a fixture the reader can push around.
 */
type CodevalancheStudioUiStateDemo = {
  queuedPrompts: CodevalancheStudioQueuedPrompt[]
  pendingAttachments: CodevalancheStudioChatPendingAttachment[]
  onRemoveQueuedPrompt: (promptId: string) => void
  onMoveQueuedPrompt: (promptId: string, directionOrIndex: "up" | "down" | number) => void
  onMakeQueuedPromptNext: (promptId: string) => void
  onClearQueuedPrompts: () => void
  onRemoveAttachment: (localId: string) => void
}

export type CodevalancheStudioUiStateOverrideResult = CodevalancheStudioUiStateOverride & {
  demo: CodevalancheStudioUiStateDemo
}

export function useCodevalancheStudioUiStateOverride(enabled = true): CodevalancheStudioUiStateOverrideResult | null {
  // The page-wide dev picker targets the main chat. Nested panes render the
  // addressed conversation's own run and retain its approvals and questions.
  const nestedChat = useContext(CodevalancheStudioCompanionSuppressedContext)
  const visible = enabled && !nestedChat
  const [override, setOverride] = useState<CodevalancheStudioUiStateOverride | null>(null)
  // Null means "not edited yet", which is different from "edited down to
  // nothing": clearing the queue has to survive a re-render, and seeding from
  // the case on every render would put the rows straight back.
  const [queued, setQueued] = useState<CodevalancheStudioQueuedPrompt[] | null>(null)
  const [attachments, setAttachments] = useState<CodevalancheStudioChatPendingAttachment[] | null>(null)

  useEffect(() => {
    if (!visible || !isCodevalancheStudioUiStateOverrideEnabled()) return
    const read = () => {
      // The stored choice wins: the URL may have been rewritten by Studio's own
      // restore, and a restored value is not something the reader just asked
      // for. `null` from storage means nothing was ever chosen in this session,
      // so a hand-typed `?__ui=` still works.
      const stored = readStoredCase()
      const search = stored === null
        ? window.location.search
        : `?${CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM}=${encodeURIComponent(stored)}`
      const next = resolveCodevalancheStudioUiStateOverride(search)
      setOverride((current) => {
        // Switching cases discards the edits made to the previous one; the
        // reader asked for a different fixture, not for their edits to follow
        // them into it.
        if (current?.caseId !== next?.caseId) {
          setQueued(null)
          setAttachments(null)
        }
        return next
      })
    }
    read()
    // The picker navigates with history.pushState, which fires no event of its
    // own; popstate covers back/forward, and the picker calls read() itself.
    window.addEventListener("popstate", read)
    window.addEventListener("codevalanche:ui-state-override", read)
    return () => {
      window.removeEventListener("popstate", read)
      window.removeEventListener("codevalanche:ui-state-override", read)
    }
  }, [visible])

  if (!visible) return null
  // Thrown from the hook, so it happens DURING the container's render and the
  // real error boundary catches it — a throw from the effect above would escape
  // to the window instead and show nothing.
  if (override?.caseId === CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE) {
    throw new StudioContainerError(STUDIO_CONTAINER_ERROR_CODE.devForcedStudioRenderCrash, "Dev-only forced Studio render failure (?__ui=recovery-render-crash).")
  }
  if (!override) return null

  const liveQueued = queued ?? [...(override.queuedPrompts ?? [])]
  const liveAttachments = attachments ?? [...(override.pendingAttachments ?? [])]

  return {
    ...override,
    queuedPrompts: liveQueued,
    pendingAttachments: liveAttachments,
    demo: {
      queuedPrompts: liveQueued,
      pendingAttachments: liveAttachments,
      onRemoveQueuedPrompt: (promptId) =>
        setQueued(liveQueued.filter((prompt) => prompt.id !== promptId)),
      onClearQueuedPrompts: () => setQueued([]),
      onMakeQueuedPromptNext: (promptId) => {
        const moving = liveQueued.find((prompt) => prompt.id === promptId)
        if (!moving) return
        setQueued([moving, ...liveQueued.filter((prompt) => prompt.id !== promptId)])
      },
      onMoveQueuedPrompt: (promptId, directionOrIndex) => {
        const from = liveQueued.findIndex((prompt) => prompt.id === promptId)
        if (from < 0) return
        const to = typeof directionOrIndex === "number"
          ? directionOrIndex
          : directionOrIndex === "up" ? from - 1 : from + 1
        if (to < 0 || to >= liveQueued.length) return
        const next = [...liveQueued]
        const [moving] = next.splice(from, 1)
        if (moving) next.splice(to, 0, moving)
        setQueued(next)
      },
      onRemoveAttachment: (localId) =>
        setAttachments(liveAttachments.filter((attachment) => attachment.localId !== localId)),
    },
  }
}
