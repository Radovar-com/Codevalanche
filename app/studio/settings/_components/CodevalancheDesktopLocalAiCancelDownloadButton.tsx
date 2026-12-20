"use client"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { X } from "@/components/ui/icons"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

/**
 * The × beside a running local model download (COR-L, owner 5 Dec 2026): on
 * the Hugging Face option row and on the progress line above the list. One
 * press cancels, with no question first, the way Codex and Claude do it; the
 * engine stops the transfer and removes the partial file. Its name says what
 * it does to a screen reader and in the hover hint.
 */
export function CodevalancheDesktopLocalAiCancelDownloadButton(input: {
  readonly onCancel: () => void
  readonly pending?: boolean
  readonly "data-testid"?: string
}) {
  const label = settingsT("settings.localModels.library.cancelDownload")
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      aria-busy={input.pending || undefined}
      data-testid={input["data-testid"]}
      onClick={() => {
        if (!input.pending) input.onCancel()
      }}
    >
      {input.pending ? <Spinner className="size-[var(--cv-icon)]" /> : <X aria-hidden />}
    </Button>
  )
}
