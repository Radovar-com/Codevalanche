import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Text that shimmers while something is in progress ("Thinking…", "Using 3
 * tools") and settles to plain text when `active` turns false. With reduced
 * motion it is plain muted text.
 */
function TextShimmer({ active = true, className, ...props }: React.ComponentProps<"span"> & { active?: boolean }) {
  return <span data-slot="text-shimmer" data-active={active ? "" : undefined} className={cn("cv-text-shimmer", className)} {...props} />
}

/**
 * Text that arrives word by word, each clearing a slight blur, instead of
 * landing as one block. For a finished piece of text (a summary, an empty
 * state, a result); not for a live token stream, which already arrives in
 * pieces. Splits on spaces, so it suits every script that uses them.
 */
function TextReveal({ text, className }: { text: string; className?: string }) {
  const words = text.split(/(\s+)/u)
  let wordIndex = 0
  return (
    <span data-slot="text-reveal" className={cn("cv-text-reveal", className)}>
      {words.map((part, index) => {
        if (/^\s+$/u.test(part) || part === "") return part
        const style = { ["--cv-word" as string]: wordIndex++ } as React.CSSProperties
        return <span key={index} style={style}>{part}</span>
      })}
    </span>
  )
}

export { TextShimmer, TextReveal }
