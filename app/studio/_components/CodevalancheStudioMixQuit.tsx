"use client"

import { useId, useLayoutEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

// A normal DOM overlay sits behind the native Mix dialog. A second native
// modal keeps the close gate responsive to repeated OS requests while asking.
export function CodevalancheStudioMixQuit({ risk, tasks = "", update = false, answer }: {
  risk: string
  tasks?: string
  /** Restarting to install an update, not quitting. */
  update?: boolean
  answer: (discard: boolean) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const label = useId()
  const body = useId()
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    try { dialog.showModal() } catch { answer(false); return }
    // The native browser surface steps aside while a page carries this mark. The
    // number is shared with the Radix dialogs, which count themselves in it.
    const { body } = document
    const held = () => Number.parseInt(body.getAttribute("data-scroll-locked") ?? "0", 10) || 0
    body.setAttribute("data-scroll-locked", String(held() + 1))
    return () => {
      const left = held() - 1
      if (left > 0) body.setAttribute("data-scroll-locked", String(left))
      else body.removeAttribute("data-scroll-locked")
      dialog.close()
    }
  }, [answer])

  return createPortal(<dialog ref={ref} aria-labelledby={label} aria-describedby={body}
      data-testid="studio-mix-quit" onCancel={event => { event.preventDefault(); answer(false) }}
      className="m-auto max-w-md rounded-[var(--cv-radius-surface)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-6 text-[var(--ui-text-primary)] backdrop:bg-black/50">
      <h2 id={label} className="text-platform-label font-semibold">{t(update ? "studio.restart.updateTitle" : "studio.restart.quitTitle")}</h2>
      <div id={body} className="my-4 grid gap-2 text-platform-body">
        {tasks && <p>{tasks}</p>}
        {risk && <p className="whitespace-pre-line"><strong>{t("studio.video.name")}</strong> · {risk}</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" data-testid="studio-mix-quit-cancel" onClick={() => answer(false)}>
          {t(update ? "studio.restart.notNow" : "studio.core.cancel")}
        </Button>
        <Button type="button" variant="destructive" data-testid="studio-mix-quit-discard" onClick={() => answer(true)}>
          {t(update ? "studio.restart.restartNow" : "studio.restart.quitNow")}
        </Button>
      </div>
    </dialog>, document.body)
}
