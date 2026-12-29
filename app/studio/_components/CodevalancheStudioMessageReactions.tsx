"use client"

import { useContext } from "react"

import { AnchoredPopover } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { SmilePlus } from "@/components/ui/icons"
import { ReactionChips, ReactionPicker } from "@/components/ui/reactions"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { ReactionsContext } from "./CodevalancheStudioMessageReactionsProvider.ts"
import {
  CODEVALANCHE_MESSAGE_REACTION_EMOJI, CODEVALANCHE_MESSAGE_REACTION_NAMES, reactionName,
  type CodevalancheMessageReactionName,
} from "./codevalancheMessageReactions.ts"
export { CodevalancheStudioMessageReactionsProvider } from "./CodevalancheStudioMessageReactionsProvider.ts"

const NAME_KEYS: Record<CodevalancheMessageReactionName, CodevalancheStudioLocaleKey> = {
  like: "studio.reactions.like", heart: "studio.reactions.heart", celebrate: "studio.reactions.celebrate", eyes: "studio.reactions.eyes",
  laugh: "studio.reactions.laugh", thanks: "studio.reactions.thanks", fire: "studio.reactions.fire", dislike: "studio.reactions.dislike",
}

/** Whether a message has emoji under it: its actions then share their line instead of floating in the gap. */
export function useMessageHasReactions(target: string | null | undefined): boolean {
  return useContext(ReactionsContext)?.list.some(row => row.target === target) ?? false
}

/** The emoji under one message: the person's own can be taken back, the agent's only read. */
export function CodevalancheStudioMessageReactionChips({ target, align }: { target: string; align: "start" | "end" }) {
  const reactions = useContext(ReactionsContext)
  const shown = reactions?.list.filter(row => row.target === target) ?? []
  if (!reactions || !shown.length) return null
  return <ReactionChips align={align} className="min-w-0" reactions={shown.map(row => {
    const name = studioT(NAME_KEYS[row.emoji])
    return {
      id: `${row.by}-${row.emoji}`,
      emoji: CODEVALANCHE_MESSAGE_REACTION_EMOJI[row.emoji],
      label: studioT(row.by === "agent" ? "studio.reactions.fromAgent" : "studio.reactions.fromYou", { reaction: name }),
      onRemove: row.by === "user" ? () => reactions.change({ target, emoji: row.emoji, on: false, excerpt: "" }) : undefined,
    }
  })} />
}

/**
 * The first 400 UTF-16 units of the answer, never half a character: a lone
 * surrogate (an emoji cut in two) makes the request body invalid JSON for the
 * engine, and the reaction could never be saved.
 */
function excerptBeginning(text: string): string {
  return text.slice(0, 400).replace(/[\uD800-\uDBFF]$/u, "").toWellFormed()
}

/** The quiet smiley among an answer's actions. */
export function CodevalancheStudioMessageReactionButton({ target, excerpt, buttonClass, iconClass }: {
  target: string
  /** The answer's words; the engine keeps only their beginning. */
  excerpt: string
  buttonClass: string
  iconClass: string
}) {
  const reactions = useContext(ReactionsContext)
  if (!reactions) return null
  const mine = new Set(reactions.list.filter(row => row.by === "user" && row.target === target).map(row => row.emoji))
  const label = studioT("studio.reactions.add")
  return (
    <AnchoredPopover label={label} openOnHover={false} className="w-auto" testId="studio-chat-reaction-picker" content={({ close }) => (
      <ReactionPicker
        options={CODEVALANCHE_MESSAGE_REACTION_NAMES.map(name => ({
          id: name, emoji: CODEVALANCHE_MESSAGE_REACTION_EMOJI[name], label: studioT(NAME_KEYS[name]), selected: mine.has(name),
        }))}
        onPick={id => {
          if (!reactionName(id)) return
          reactions.change({ target, emoji: id, on: !mine.has(id), excerpt: excerptBeginning(excerpt) })
          close()
        }}
      />
    )}>
      <Button variant="ghost" size="icon-xs" type="button" className={buttonClass} aria-label={label} title={label}>
        <SmilePlus aria-hidden="true" className={iconClass} />
      </Button>
    </AnchoredPopover>
  )
}
