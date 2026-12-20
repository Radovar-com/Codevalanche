"use client"
import { Copy, Download } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  CODEVALANCHE_PROFILE_SHARE_AVATAR_FALLBACK,
  CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE,
  CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT,
  CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS,
  CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH,
  CODEVALANCHE_PROFILE_SHARE_HEATMAP_COLORS,
  CODEVALANCHE_PROFILE_SHARE_PROVIDER_EMPTY,
  copyCodevalancheProfileSharePng,
  createCodevalancheProfileShareCardData,
  codevalancheProfileShareFilename,
  codevalancheProfileShareHeatmapLevel,
  codevalancheProfileShareProviderBadgeColor,
  downloadCodevalancheProfileSharePng,
  codevalancheProfileShareTileLabels,
  formatCodevalancheProfileShareCount,
  formatCodevalancheProfileShareDays,
  openCodevalancheProfileShareIntent,
  renderCodevalancheProfileSharePng,
  type CodevalancheProfileShareCardData,
  type CodevalancheProfileShareProjectionInput,
  type CodevalancheProfileShareTarget,
} from "./codevalancheProfileShare.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";

const CODEVALANCHE_PROFILE_SHARE_PREVIEW_WIDTH = 480

// Every colour this preview draws comes from codevalancheProfileShare.ts, which
// is the same table the canvas rasteriser reads. The preview used to keep its
// own copy of the heatmap ramp and its own avatar/badge literals, so the two
// render paths could drift apart without anything failing — and they did.

export type CodevalancheProfileShareDialogProps = CodevalancheProfileShareProjectionInput & {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** UTC day used only in the local download filename. */
  readonly today?: string
}

type CodevalancheProfileShareBusyAction = CodevalancheProfileShareTarget | "copy" | "save"

export function CodevalancheProfileShareDialog(input: CodevalancheProfileShareDialogProps) {
  const previewRef = useRef<HTMLDivElement | null>(null)
  const [previewWidth, setPreviewWidth] = useState(CODEVALANCHE_PROFILE_SHARE_PREVIEW_WIDTH)
  const [busy, setBusy] = useState<CodevalancheProfileShareBusyAction | null>(null)
  const [status, setStatus] = useState("")
  const cardData = useMemo(
    () => createCodevalancheProfileShareCardData(input),
    [input.identity, input.peakDayTokens, input.snapshot, input.topProvider],
  )

  useEffect(() => {
    if (!input.open) {
      setBusy(null)
      setStatus("")
      return
    }
    const node = previewRef.current
    if (!node) return
    const applyWidth = (width: number) => {
      setPreviewWidth(Math.max(1, Math.min(CODEVALANCHE_PROFILE_SHARE_PREVIEW_WIDTH, Math.floor(width))))
    }
    applyWidth(node.clientWidth || CODEVALANCHE_PROFILE_SHARE_PREVIEW_WIDTH)
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => applyWidth(node.clientWidth || CODEVALANCHE_PROFILE_SHARE_PREVIEW_WIDTH)
      window.addEventListener("resize", onResize)
      return () => window.removeEventListener("resize", onResize)
    }
    const observer = new ResizeObserver((entries) => {
      applyWidth(entries[0]?.contentRect.width ?? node.clientWidth)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [input.open])

  const renderPng = () => renderCodevalancheProfileSharePng(cardData)

  const handleCopy = () => {
    setBusy("copy")
    setStatus("")
    return renderPng()
      .then(async (blob) => {
        if (!blob) {
          setStatus(settingsT("settings.common.couldNotRenderTheImage"))
          return
        }
        const result = await copyCodevalancheProfileSharePng(blob)
        setStatus(result === "copied"
          ? settingsT("settings.profileShare.copiedImageToClipboard")
          : result === "unavailable"
            ? settingsT("settings.profileShare.imageCopyUnavailableUseSaveInstead")
            : settingsT("settings.profileShare.couldNotCopyTheImageUseSaveInstead"))
      })
      .finally(() => setBusy(null))
  }

  const handleShare = (target: CodevalancheProfileShareTarget) => {
    setBusy(target)
    setStatus("")
    return renderPng()
      .then(async (blob) => {
        const copyResult = blob ? await copyCodevalancheProfileSharePng(blob) : "failed"
        const opened = await openCodevalancheProfileShareIntent(target)
        if (!opened) {
          setStatus(copyResult === "copied"
            ? settingsT("settings.profileShare.imageCopiedButTheSocialComposerCouldNot")
            : settingsT("settings.profileShare.theSocialComposerCouldNotOpenUseSave"))
          return
        }
        setStatus(copyResult === "copied"
          ? settingsT("settings.profileShare.imageCopiedPasteItIntoYourPost")
          : copyResult === "unavailable"
            ? settingsT("settings.profileShare.composerOpenedImageCopyUnavailableUseSaveTo")
            : settingsT("settings.profileShare.composerOpenedUseSaveToAttachTheImage"))
      })
      .finally(() => setBusy(null))
  }

  const handleSave = () => {
    setBusy("save")
    setStatus("")
    return renderPng()
      .then((blob) => {
        if (!blob) {
          setStatus(settingsT("settings.common.couldNotRenderTheImage"))
          return
        }
        const saved = downloadCodevalancheProfileSharePng(
          blob,
          codevalancheProfileShareFilename(input.today),
        )
        setStatus(saved ? settingsT("settings.profileShare.savedPngToYourDownloads") : settingsT("settings.profileShare.couldNotSaveTheImage"))
      })
      .finally(() => setBusy(null))
  }

  const actionsDisabled = busy !== null
  const previewScale = previewWidth / CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH

  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent closeLabel={settingsT("common.close")} className="sm:max-w-[var(--cv-size-profile-share-dialog-max-w)]" aria-busy={actionsDisabled}>
        <DialogHeader>
          <DialogTitle className="text-center text-xl">{settingsT("settings.profileShare.shareYourActivity")}</DialogTitle>
          <DialogDescription className="sr-only">
            {settingsT("settings.profileShare.previewCopySaveOrShareYourCodevalancheActivity")}</DialogDescription>
        </DialogHeader>
        <div className="mt-1 flex flex-col items-center gap-6 px-2 pb-1">
          <div
            ref={previewRef}
            className="w-full max-w-[var(--cv-size-profile-share-dialog-max-w-compact)] overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-white shadow-sm"
            style={{ aspectRatio: `${CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH} / ${CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT}` }}
          >
            <div
              style={{
                width: CODEVALANCHE_PROFILE_SHARE_CARD_WIDTH,
                height: CODEVALANCHE_PROFILE_SHARE_CARD_HEIGHT,
                transform: `scale(${previewScale})`,
                transformOrigin: "top left",
              }}
            >
              <CodevalancheProfileShareCardPreview data={cardData} />
            </div>
          </div>

          <div className="flex flex-wrap items-start justify-center gap-x-6 gap-y-4">
            <CodevalancheProfileShareAction
              label={settingsT("common.copy")}
              ariaLabel={settingsT("settings.profileShare.copyImage")}
              busy={busy === "copy"}
              disabled={actionsDisabled}
              onClick={() => void handleCopy()}
            >
              <Copy size="lg" />
            </CodevalancheProfileShareAction>
            <CodevalancheProfileShareAction
              label="X"
              ariaLabel={settingsT("settings.profileShare.shareOn", { platform: "X" })}
              busy={busy === "x"}
              disabled={actionsDisabled}
              onClick={() => void handleShare("x")}
            >
              <span aria-hidden className="text-sm font-semibold">X</span>
            </CodevalancheProfileShareAction>
            <CodevalancheProfileShareAction
              label="LinkedIn"
              ariaLabel={settingsT("settings.profileShare.shareOn", { platform: "LinkedIn" })}
              busy={busy === "linkedin"}
              disabled={actionsDisabled}
              onClick={() => void handleShare("linkedin")}
            >
              <span aria-hidden className="text-sm font-semibold">in</span>
            </CodevalancheProfileShareAction>
            <CodevalancheProfileShareAction
              label="Reddit"
              ariaLabel={settingsT("settings.profileShare.shareOn", { platform: "Reddit" })}
              busy={busy === "reddit"}
              disabled={actionsDisabled}
              onClick={() => void handleShare("reddit")}
            >
              <span aria-hidden className="text-sm font-semibold">r/</span>
            </CodevalancheProfileShareAction>
            <CodevalancheProfileShareAction
              label={settingsT("common.save")}
              ariaLabel={settingsT("settings.profileShare.saveImage")}
              busy={busy === "save"}
              disabled={actionsDisabled}
              onClick={() => void handleSave()}
            >
              <Download size="lg" />
            </CodevalancheProfileShareAction>
          </div>

          <p
            className="min-h-4 text-center text-xs text-[var(--cv-fg-muted)]"
            role="status"
            aria-live="polite"
          >
            {status || "\u00a0"}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function CodevalancheProfileShareCardPreview(input: { readonly data: CodevalancheProfileShareCardData }) {
  const { data } = input
  const maxActivity = Math.max(0, ...data.heatmap.map((cell) => cell.tokens || cell.runs))
  const startPadding = CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS - data.heatmap.length
  const cells = Array.from({ length: CODEVALANCHE_PROFILE_SHARE_CARD_HEATMAP_DAYS }, (_, index) => {
    const cell = data.heatmap[index - startPadding]
    const level = codevalancheProfileShareHeatmapLevel(cell ? cell.tokens || cell.runs : 0, maxActivity)
    return { key: cell?.date ?? `empty-${index}`, level }
  })
  const avatarImageStyle = data.identity.avatarImageDataUrl
    ? { backgroundImage: `url(${JSON.stringify(data.identity.avatarImageDataUrl).slice(1, -1)})` }
    : undefined
  const labels = codevalancheProfileShareTileLabels()
  const tiles = [
    [formatCodevalancheProfileShareCount(data.stats.lifetimeTokens), labels.lifetime],
    [formatCodevalancheProfileShareCount(data.stats.peakDayTokens), labels.peakDay],
    [formatCodevalancheProfileShareDays(data.stats.currentStreakDays), labels.currentStreak],
    [formatCodevalancheProfileShareDays(data.stats.longestStreakDays), labels.longestStreak],
  ] as const

  return (
    <div
      className="flex h-[var(--cv-size-profile-share-dialog-h)] w-[var(--cv-size-profile-share-dialog-w)] flex-col justify-center gap-6 overflow-hidden bg-white px-8 font-sans text-slate-900"
      data-testid="codevalanche-profile-share-card"
      role="img"
      aria-label={settingsT("settings.profileShare.codevalancheActivityCardForDisplayname", { displayName: data.identity.displayName })}
    >
      <div className="flex min-w-0 items-center justify-between gap-6">
        <div className="flex min-w-0 flex-1 items-center gap-4">
          <span
            className="flex h-16 w-[calc(var(--cv-u)*64)] shrink-0 items-center justify-center overflow-hidden rounded-[var(--cv-radius-pill)] bg-cover bg-center text-lg font-medium text-white"
            style={{
              backgroundColor: `var(${data.identity.avatarColorToken}, ${CODEVALANCHE_PROFILE_SHARE_AVATAR_FALLBACK})`,
              ...avatarImageStyle,
            }}
            aria-hidden
          >
            {data.identity.avatarImageDataUrl ? null : data.identity.initials}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="truncate text-2xl font-normal tracking-tight">
              {data.identity.displayName}
            </span>
            <span className="truncate text-base font-normal text-slate-400">{data.identity.handle}</span>
          </span>
        </div>
        <span className="flex shrink-0 items-center gap-2 text-xl font-normal tracking-tight text-slate-600">
          <span
            className="flex h-6 w-6 items-center justify-center rounded-[var(--cv-radius-panel)] text-xs font-semibold text-white"
            style={{ backgroundColor: CODEVALANCHE_PROFILE_SHARE_BRAND_PURPLE }}
            aria-hidden
          >
            C
          </span>
          {data.brand}
        </span>
      </div>

      <div
        className="grid w-fit grid-flow-col grid-rows-7 gap-1"
        aria-hidden
      >
        {cells.map((cell) => (
          <span
            key={cell.key}
            className="size-[var(--cv-icon-lg)] rounded-[var(--cv-radius-control)]"
            style={{ backgroundColor: CODEVALANCHE_PROFILE_SHARE_HEATMAP_COLORS[cell.level] }}
          />
        ))}
      </div>

      <div className="flex items-stretch">
        {tiles.map(([value, label]) => (
          <CodevalancheProfileShareTile key={label} value={value} label={label} />
        ))}
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <span className="flex min-w-0 items-center gap-2 text-xl font-normal tracking-tight">
            <span
              className="size-[var(--cv-icon)] shrink-0 rounded-[var(--cv-radius-pill)]"
              style={{
                backgroundColor: data.topProvider
                  ? codevalancheProfileShareProviderBadgeColor(data.topProvider.driverId)
                  : CODEVALANCHE_PROFILE_SHARE_PROVIDER_EMPTY,
              }}
              aria-hidden
            />
            <span className="max-w-[calc(var(--cv-u)*96)] truncate">
              {data.topProvider?.label ?? "—"}
            </span>
            {data.topProvider?.percent === null || data.topProvider === null
              ? null
              : <span>{Math.round(data.topProvider.percent)}%</span>}
          </span>
          <span className="text-sm font-normal text-slate-400">{settingsT("settings.profileShare.topProvider")}</span>
        </div>
      </div>
    </div>
  )
}

function CodevalancheProfileShareTile(input: { readonly value: string; readonly label: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
      <span className="text-2xl font-normal leading-none tracking-tight">{input.value}</span>
      <span className="text-sm font-normal text-slate-400">{input.label}</span>
    </div>
  )
}

function CodevalancheProfileShareAction(input: {
  readonly label: string
  readonly ariaLabel: string
  readonly busy: boolean
  readonly disabled: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  return (
    <span className="flex flex-col items-center gap-2">
      <Button variant="native" size="unstyled"
        type="button"
        onClick={input.onClick}
        disabled={input.disabled}
        aria-label={input.ariaLabel}
        className="flex h-14 w-14 items-center justify-center rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg)] ui-hover-surface disabled:cursor-wait disabled:opacity-40"
      >
        {input.busy ? <span aria-hidden className="animate-pulse">…</span> : input.children}
      </Button>
      <span className="text-xs text-[var(--cv-fg-muted)]">{input.label}</span>
    </span>
  )
}
