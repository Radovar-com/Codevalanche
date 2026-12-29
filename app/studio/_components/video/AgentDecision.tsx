import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import type { MixHistory } from "../../../../lib/desktop/video/model.ts"
import { agentReviews } from "./agentReview.ts"
import { Choice, Glyph, type Words } from "./ui.tsx"

export function AgentDecision({ history, l, disabled, commit }: {
  history: MixHistory
  l: Words
  disabled: boolean
  commit: (next: MixHistory, label: string) => void
}) {
  const reviews = useMemo(() => agentReviews(history), [history])
  const [picked, pick] = useState<{ history: MixHistory; id: string }>()
  const review = (picked?.history === history && reviews.find(r => r.id === picked.id)) || reviews[0]
  const [choosing, choose] = useState<MixHistory>()
  const [failed, fail] = useState<MixHistory>()
  if (!review) return null
  const label = l("mix.revision.removeAI")
  function remove(choice?: "mine" | "original") {
    if (disabled || !review) return
    if (!choice && review.conflicts.length) {
      choose(history)
      return
    }
    try {
      commit(review.remove(label, choice), label)
      choose(undefined)
    } catch { fail(history) }
  }
  return <section className="mix-decision" aria-label={label}>
    {reviews.length > 1 ? <Choice aria-label={label} value={review.id} data-testid="mix-choose-decision"
      disabled={disabled || choosing === history} change={id => pick({ history, id })}
      groups={[{ options: reviews.map(r => [r.id, r.step + " · " + r.label] as const) }]}/>
      : <small dir="auto">{review.label}</small>}
    {choosing === history ? <>
      <strong role="status">{l("mix.revision.conflict")}</strong>
      {review.conflicts.map(a => <bdi key={a.id}>{a.file?.name ?? a.text}</bdi>)}
      <Button variant="native" size="unstyled" className="primary" data-testid="mix-keep-mine"
        disabled={disabled} onClick={() => remove("mine")}>{l("mix.revision.keepMine")}</Button>
      <Button variant="native" size="unstyled" data-testid="mix-restore-original"
        disabled={disabled} onClick={() => remove("original")}>{l("mix.revision.restoreOriginal")}</Button>
      <Button variant="native" size="unstyled" onClick={() => choose(undefined)}>{l("mix.recent.cancel")}</Button>
    </> : <Button variant="native" size="unstyled" data-testid="mix-remove-ai"
      disabled={disabled} onClick={() => remove()}><Glyph name="undo"/>{label}</Button>}
    {failed === history && <small role="alert">{l("mix.workbench.invalidEdit")}</small>}
  </section>
}
