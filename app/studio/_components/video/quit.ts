import { scheduleCancellableBrowserTimeout } from "../../../../lib/ui/browserTimer.ts"

// A close request may arrive during a page transition. An old page can leave a
// write behind while a new one already has an editor. Both own their own save.
type QuitSave = () => Promise<boolean>
type QuitOwner = { save: QuitSave, refused?: () => void }
const owners = new Set<QuitOwner>()
// A write that never answers must not hold the window without a word. It goes on, and the next close waits for it again.
const answerMs = 30_000

/** `refused` tells the person why the app stays open. */
export function registerVideoQuit(save: QuitSave, refused?: () => void) {
  const owner = { save, refused }
  owners.add(owner)
  return () => { owners.delete(owner) }
}

function answered(save: QuitSave) {
  return new Promise<boolean>(resolve => {
    const cancel = scheduleCancellableBrowserTimeout(() => resolve(false), answerMs)
    void Promise.resolve().then(save).catch(error => {
      // eslint-disable-next-line no-console -- the raw cause stays in the log
      console.debug("[mix] quit-save", error)
      return false
    }).then(saved => { cancel(); resolve(saved) })
  })
}

export async function prepareVideoQuit(): Promise<boolean> {
  const pending = [...owners]
  const results = await Promise.all(pending.map(async owner => {
    const saved = owners.has(owner) && await answered(owner.save)
    if (!saved && owners.has(owner)) owner.refused?.()
    return saved
  }))
  // Never apply an earlier answer to a newly mounted editor.
  return results.every(Boolean) && [...owners].every(owner => pending.includes(owner))
}
