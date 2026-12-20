"use client"

import { Button } from "@/components/ui/button"
import { Square } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

import type { ComputerUsePipPreview } from "../computer-use-pip/computerUsePipPolling"

export function CodevalancheComputerUsePipSurface({ preview, status, captureAge, onStop }: {
  preview: ComputerUsePipPreview | null
  status: string
  captureAge: string | null
  onStop: () => void
}) {
  const capturedAt = captureAge && preview?.capturedAtMs !== undefined ? new Date(preview.capturedAtMs) : null
  const latestScreenshot = studioT("studio.computerUsePip.latestScreenshot")

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#111214] text-white" data-testid="codevalanche-computer-use-pip-surface">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-white/10 px-3">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold">
            {preview?.sessionTitle || studioT("studio.core.computerUse")}
          </div>
          <div className="mt-1 truncate text-platform-caption text-white/55" data-testid="codevalanche-computer-use-pip-status">
            {status}
            {capturedAt && !Number.isNaN(capturedAt.valueOf()) ? (
              <time dateTime={capturedAt.toISOString()} title={capturedAt.toLocaleString()}
                aria-label={`${latestScreenshot} ${captureAge}`}>
                {" · "}{status === latestScreenshot ? "" : `${latestScreenshot} `}{captureAge}
              </time>
            ) : null}
          </div>
        </div>
        <Button variant="outline" size="sm"
          type="button"
          onClick={onStop}
          className="ms-3"
        >
          <Square aria-hidden className="size-[var(--cv-icon)] fill-current text-[var(--cv-danger)]" /> {studioT("studio.core.runningStop")}
        </Button>
      </header>
      <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
        {preview ? (
          <img
            key={preview.observationId}
            src={preview.imageUrl}
            alt={studioT("studio.computerUsePip.observationAlt")}
            className="h-full w-full object-contain"
          />
        ) : (
          <div className="grid h-full place-items-center px-6 text-center text-xs text-white/50">
            {status}
          </div>
        )}
      </div>
    </div>
  )
}
