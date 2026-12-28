"use client"

import { Button } from "@/components/ui/button"
import type { ReactNode } from "react"

// The desktop shell answers window.confirm with a promise, which reads as "yes".
// A question that protects the person's work is therefore asked on the page.
export function DiscardQuestion({ text, stay, discard, onStay, onDiscard }: {
  text: string, stay: string, discard: string, onStay: () => void, onDiscard: () => void
}): ReactNode {
  return <div className="cvcut-question" role="alertdialog" aria-label={text} data-testid="clip-question"
    onKeyDown={event => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      onStay()
    }}>
    <p>{text}</p>
    <Button variant="native" size="unstyled" type="button" autoFocus data-testid="clip-question-stay" onClick={onStay}>{stay}</Button>
    <Button variant="native" size="unstyled" type="button" className="danger" data-testid="clip-question-discard" onClick={onDiscard}>{discard}</Button>
  </div>
}
