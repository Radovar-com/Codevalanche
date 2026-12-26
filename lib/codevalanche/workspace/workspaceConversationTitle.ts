import { truncateCodevalancheText } from "../text/codevalancheTextBoundary.ts"
import { shortenWorkspaceConversationPromptTitle } from "./workspaceConversationShortTitle.ts"

export function buildWorkspaceConversationTitleFromPrompt(prompt: string) {
  const cleaned = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
    ?.replace(/^[-*#>\s]+/, "")
    .replace(/`{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return null

  const words = shortenWorkspaceConversationPromptTitle(cleaned).split(/\s+/).slice(0, 9).join(" ")
  const truncated = words.length > 64 ? `${truncateCodevalancheText(words, 61).trim()}...` : words
  return truncated.replace(/[.,;:!?-]+$/g, "").trim() || null
}

/**
 * THE HARNESS'S TITLE, HANDED FROM THE RUN TO THE TURN'S WRITER (owner, 14 Oct
 * 2026). The native adapter that runs a conversation's first turn asks its
 * harness for a title and offers the answer here under the run id; the one
 * writer of the run's turn takes it once the turn completed successfully and
 * applies it only to a title nobody chose (`applyWorkspaceConversationHarness-
 * TitleAfterFirstTurn`). Taking removes the offer, so a run's title is applied
 * at most once whoever writes its turn, and no harness is ever asked twice.
 *
 * Keyed on `globalThis` like the live-control registry: the adapter and the
 * transcript writer may be different module generations (Next chunks). An
 * offer nobody takes is dropped a while after its answer settled, so a run
 * whose turn is never written cannot hold memory.
 */
export type CodevalancheHarnessConversationTitleOffer =
  | { readonly settled: true; readonly title: string | null }
  | { readonly settled: false; readonly title: Promise<string | null> }

const OFFERS_KEY = Symbol.for("codevalanche.workspace.harnessConversationTitles.v1")
type OfferEntry = { settled: boolean; title: string | null; readonly promise: Promise<string | null>; readonly token: object }
type OffersGlobal = typeof globalThis & { [OFFERS_KEY]?: Map<string, OfferEntry> }

function offers(): Map<string, OfferEntry> {
  const root = globalThis as OffersGlobal
  root[OFFERS_KEY] ??= new Map()
  return root[OFFERS_KEY]
}

/** Takes (and removes) the offer for `runId`: its answer when already in, else the answer to come. */
export function takeCodevalancheHarnessConversationTitle(runId: string): CodevalancheHarnessConversationTitleOffer | null {
  const id = runId.trim()
  const entry = id ? offers().get(id) : undefined
  if (!entry) return null
  offers().delete(id)
  return entry.settled ? { settled: true, title: entry.title } : { settled: false, title: entry.promise }
}
