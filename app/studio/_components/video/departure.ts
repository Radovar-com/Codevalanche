import { showToast } from "@/components/ui/toast"
import { registerStudioMixClosing } from "../codevalancheStudioMixProtection.ts"
import { registerVideoQuit } from "./quit.ts"

// Work whose page has already gone away. The next conversation stays free to use,
// but closing the app asks until the work is safe.
function protect(risk: string) {
  const release = registerStudioMixClosing(() => risk)
  const stop = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
  window.addEventListener("beforeunload", stop)
  return () => { release(); window.removeEventListener("beforeunload", stop) }
}

/**
 * Finishes the save of a montage. A failure keeps the montage and offers another try. Closing the
 * app is another try too: a second failure lets the close go on to its question, where the risk is
 * still registered, so nothing is given up without an answer.
 */
export function saveDeparted(save: () => Promise<unknown>, words: { risk: string, failed: string, retry: string },
  pending: Promise<unknown> | null = null) {
  const release = protect(words.risk)
  let state: "writing" | "failed" | "silent" = "writing"
  const detach = registerVideoQuit(async () => {
    if (state === "silent") return true
    if (state === "writing") return writing
    await again()
    return true
  }, () => {
    if (state === "failed") return
    state = "silent"
    showToast({ kind: "error", message: words.failed })
  })
  async function attempt(task?: Promise<unknown> | null): Promise<boolean> {
    state = "writing"
    try {
      await (task ?? save())
      release()
      detach()
      return true
    } catch (error) {
      // eslint-disable-next-line no-console -- the raw cause stays in the log
      console.debug("[mix] left-montage", error)
      state = "failed"
      showToast({ kind: "error", message: words.failed, durationMs: Infinity,
        action: { label: words.retry, onClick: () => { if (state === "failed") void again() } } })
      return false
    }
  }
  const again = () => writing = attempt()
  let writing = attempt(pending)
}

/** A recording that never became a montage has no project to go to. It waits for its download. */
export function offerDeparted(file: File, words: { risk: string, ready: string, download: string }) {
  const release = protect(words.risk)
  showToast({ kind: "notice", message: words.ready, durationMs: Infinity, action: { label: words.download, onClick: () => {
    const link = document.createElement("a")
    const url = URL.createObjectURL(file)
    link.href = url
    link.download = "Codevalanche-demo.mp4"
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    release()
  } } })
}
