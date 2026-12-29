import { useState, useSyncExternalStore } from "react"
import type { AutomationFormState } from "./codevalancheStudioAutomationForm"

/** One automation being written: its words, where it will run, and how its last save went. */
type AutomationDraft = {
  readonly form: AutomationFormState | null
  readonly project: string
  readonly saving: boolean
  /** When the save on its way was sent, and whether the person stopped looking at it since. */
  readonly sentAt: number
  readonly aside: boolean
  readonly refusal: { readonly message: string; readonly detail: string | null } | null
  /** The project a draft was just saved in: whichever page is open by then reads it again. */
  readonly saved: { readonly project: string } | null
}
/** After this long without an answer, the way back works again. */
const ANSWER_WAIT_MS = 30_000
const NOTHING: AutomationDraft = { form: null, project: "", saving: false, sentAt: 0, aside: false, refusal: null, saved: null }

function createAutomationDraftStore() {
  let draft = NOTHING
  let opened = 0
  const listeners = new Set<() => void>()
  const put = (next: AutomationDraft) => {
    draft = next
    for (const listener of [...listeners]) listener()
  }
  return {
    read: () => draft,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Which draft is open: the answer to a save belongs to the one it was sent from. */
    opened: () => opened,
    open(form: AutomationFormState, project: string) {
      opened++
      put({ ...NOTHING, form, project })
    },
    close(savedIn?: string) {
      opened++
      put(savedIn === undefined ? NOTHING : { ...NOTHING, saved: { project: savedIn } })
    },
    /** What is being saved stays on screen for its answer; one that never comes only sets it aside. */
    leave(): boolean {
      if (!draft.saving) this.close()
      else if (performance.now() - draft.sentAt < ANSWER_WAIT_MS) return false
      else put({ ...draft, aside: true })
      return true
    },
    /** A draft set aside comes back before another is begun: its words are still only here. */
    resume(): boolean {
      if (!draft.aside) return false
      put({ ...draft, aside: false })
      return true
    },
    change: (part: Partial<AutomationDraft>) => put({ ...draft, ...part }),
  }
}

/** The page's draft outlives the page: another section, a refusal meanwhile, and the words are still there. */
const pageDraft = createAutomationDraftStore()

export function useCodevalancheStudioAutomationDraft(page: boolean) {
  const [store] = useState(() => page ? pageDraft : createAutomationDraftStore())
  return [useSyncExternalStore(store.subscribe, store.read, store.read), store] as const
}
