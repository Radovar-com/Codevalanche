"use client"
import { CodevalancheStudioComposerPluginPicker, type ComposerPlugins } from "./CodevalancheStudioComposerPluginPicker"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { TransientPanel } from "@/components/ui/transient-panel"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { localizeCodevalancheFailureReason } from "@/lib/localization/codevalancheLocalizedFailure"

import { useConnectBrowser } from "./CodevalancheConnectedBrowser"
import { ProjectActions, type ProjectActionTarget } from "./ProjectActions"
import { useStudioMixLaunch } from "./CodevalancheStudioPaneMix"
import { lazy, Suspense, useLayoutEffect, useRef, useState, type RefObject } from "react"
import {
  Puzzle,
  Globe,
  Braces,
  ChevronRight,
  ErrorNotice, Warning,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
  Paperclip,
  Plus,
  X,
} from "@/components/ui/icons"
import { Spinner } from "@/app/_components/Spinner"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SimpleTooltip } from "@/components/ui/tooltip"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  COMPOSER_PREVIEW_CHIP_CLASS,
  COMPOSER_PREVIEW_CHIP_OPENABLE_CLASS,
  COMPOSER_PREVIEW_CHIP_REMOVE_CLASS,
  INLINE_CHIP_ICON_CLASS,
  INLINE_CHIP_ICON_GAP_CLASS,
  INLINE_CHIP_STRIP_CLASS,
} from "@/lib/ui/inline-chip-styles"
import type { CodevalancheStudioChatPendingAttachment } from "./codevalancheStudioChatPanelShared"
import { ComposerImageDrawing } from "./ComposerImageDrawing"
import { InlineChip } from "./InlineChip"
import { formatAttachmentSize } from "./codevalancheStudioChatTimelineFormat"
import { formatStudioComposerPasteCardSummary, resolveStudioComposerPasteCardTitle, resolveStudioComposerPastedAttachmentInlineText } from "./codevalancheStudioComposerPasteModel"
import {
  formatStudioComposerReferenceChipLabel,
  type StudioComposerReference,
} from "./codevalancheStudioComposerReferenceModel"

const VideoEditor = lazy(() => import("./video/Editor"))

const COMPOSER_ADD_MENU_ICON_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]"
const COMPOSER_ADD_MENU_LABEL_CLASS = "min-w-0 flex-1 whitespace-normal break-words"
/**
 * The trailing slot explains why an entry is off.
 *
 * Measured on the tokens in app/globals.css:
 * `--codevalanche-neutral-500` is #7A849C on the light surface (#FFFFFF) =
 * 3.74:1 and #6F7A95 on the dark one (#12182B) = 4.11:1 -- both under the 4.5:1
 * AA floor for body text, and globals.css already records that the same value
 * failed AA when it was `--ui-text-muted`. `--ui-text-muted` today is #64708A =
 * 4.97:1 light and #8792AD = 5.66:1 dark, so the slot moves onto it.
 */
const COMPOSER_ADD_MENU_META_CLASS = "max-w-[45%] whitespace-normal break-words text-end text-platform-caption text-[var(--cv-fg-muted)]"

/**
 * Props for a menu entry that is off, with a reason the user must be able to
 * read (D25's "this model declares no slash commands", D38's archived notice).
 *
 * NOT Radix `disabled`. `disabled` stamps `data-[disabled]`, and the shared
 * overlay item class paints that at `opacity-50`, which takes the reason to
 * 1.78:1 on the light surface and 1.97:1 on the dark one -- unreadable, and a
 * refusal nobody can read is worse than no refusal. `disabled` also drops the
 * entry out of menu keyboard navigation, so a keyboard reader would never hear
 * the reason at all. `aria-disabled` plus a refused `onSelect` keeps the entry
 * reachable, announced and legible, and still does nothing when chosen.
 */
function composerAddMenuOffProps(reason: string | null, onSelect: () => void) {
  return {
    "aria-disabled": reason === null ? undefined : (true as const),
    onSelect: (event: Event) => {
      if (reason !== null) {
        event.preventDefault()
        return
      }
      onSelect()
    },
  }
}

export function CodevalancheStudioChatPendingAttachments(input: {
  attachments: CodevalancheStudioChatPendingAttachment[]
  attachmentFeedback: string | null
  /**
   * A measured capability limit of the SELECTED runtime, raised for files that
   * were accepted. It is a notice, never a refusal: the file is still
   * delivered and still named to the agent.
   */
  attachmentCapabilityNotice?: "localModelCannotSeeImages" | null
  /** Only for a surface whose files cannot be removed; the composer's always can. */
  removeDisabled?: boolean
  editorRef?: RefObject<HTMLTextAreaElement | null>
  onAddAttachmentFiles?: (files: File[], options?: import("./containers/useStudioChatAttachments").StudioChatAttachmentAddOptions) => void
  onPreviewAttachment: (attachment: CodevalancheStudioChatPendingAttachment) => void
  onRemoveAttachment: (localId: string) => void
  /**
   * "Show in text field" on a pasted-text card: the paste goes back into the
   * composer as plain text and the card is removed. Absent = no such action
   * (a surface that cannot edit the draft).
   */
  onShowAttachmentInTextField?: (attachment: CodevalancheStudioChatPendingAttachment) => void | Promise<boolean | undefined>
  showInTextFieldDisabled?: boolean
  onDismissAttachmentFeedback: () => void
  onDismissAttachmentCapabilityNotice?: () => void
}) {
  const imageAttachments = input.attachments.filter((a) => a.kind === "image")
  const failedImages = imageAttachments.filter(attachment => attachment.status === "error")
  const nonImageAttachments = input.attachments.filter((a) => a.kind !== "image")
  const removedDocument = useRef<{ button: HTMLElement; preview: HTMLElement } | null>(null)
  useLayoutEffect(() => {
    const pending = removedDocument.current
    removedDocument.current = null
    if (pending && !pending.button.isConnected && pending.preview.isConnected && document.activeElement === document.body) {
      pending.preview.focus()
    }
  }, [input.attachments])

  return (
    <>
      {input.attachments.length > 0 ? (
        <div className="flex flex-col gap-2 pb-2" data-testid="studio-pending-attachments">
          {imageAttachments.length > 0 ? (
            <div className="flex max-h-[112px] flex-wrap items-start gap-2 overflow-y-auto pe-1" data-testid="studio-pending-image-attachments">
              {imageAttachments.map((attachment) => {
                const canPreviewAttachment = Boolean(attachment.previewUrl)
                const failedUploadLabel = attachment.status === "error"
                  ? studioT("studio.composer.attachmentUploadFailedFor", { name: attachment.fileName })
                  : null
                const failedUploadTitle = failedUploadLabel
                  ? [failedUploadLabel, attachment.error].filter(Boolean).join("\n")
                  : null
                const imageTitle = failedUploadTitle
                  || `${attachment.fileName} (${formatAttachmentSize(attachment.sizeBytes)})`
                return (
                  <div
                    key={attachment.localId}
                    role="group"
                    data-testid="studio-composer-image-attachment"
                    data-attachment-state={attachment.status}
                    aria-label={failedUploadLabel || attachment.fileName}
                    title={imageTitle}
                    className="group relative w-[72px] min-w-0 shrink-0"
                  >
                    <Button
                      variant="native"
                      size="unstyled"
                      type="button"
                      disabled={!canPreviewAttachment}
                      onClick={() => {
                        if (canPreviewAttachment) input.onPreviewAttachment(attachment)
                      }}
                      data-testid="studio-composer-attachment-thumbnail"
                      aria-label={studioT("studio.message.attachmentPreview", { name: attachment.fileName })}
                      className="cv-interactive relative flex aspect-square focus-visible:ring-inset w-[72px] min-w-0 items-center justify-center overflow-hidden rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] disabled:cursor-default"
                    >
                      {canPreviewAttachment ? (
                        <img
                          src={attachment.previewUrl || undefined}
                          alt=""
                          aria-hidden="true"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <ImageIcon className="size-[var(--cv-icon-lg)] text-[var(--cv-fg-muted)]" aria-hidden="true" />
                      )}
                    </Button>
                    {input.onAddAttachmentFiles && !input.removeDisabled && !input.showInTextFieldDisabled &&
                      attachment.status === "ready" && attachment.id && attachment.previewUrl ?
                      <ComposerImageDrawing key={attachment.id} attachment={attachment} add={input.onAddAttachmentFiles} /> : null}
                    {failedUploadLabel ? (
                      <span
                        data-testid="studio-composer-attachment-error"
                        className="mt-1 block min-w-0 truncate text-platform-caption text-[var(--cv-danger)]"
                        title={failedUploadTitle ?? undefined}
                      >
                        {studioT("studio.composer.attachmentUploadFailed")}
                      </span>
                    ) : (
                      <span
                        className="mt-1 block min-w-0 truncate text-platform-caption text-[var(--cv-fg-muted)]"
                        title={attachment.fileName}
                      >
                        {attachment.fileName}
                      </span>
                    )}
                    {attachment.status === "uploading" ? (
                      <span className="absolute bottom-6 start-1 inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]/95">
                        <Spinner className="size-[calc(var(--cv-icon)*0.75)] text-[var(--cv-fg-muted)]" />
                      </span>
                    ) : attachment.status === "error" ? (
                      <span className="absolute bottom-6 start-1 inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full border border-[var(--cv-danger)] bg-[var(--cv-surface)] text-[var(--cv-danger)]">
                        <ErrorNotice className="size-[calc(var(--cv-icon)*0.75)]" aria-hidden="true" />
                      </span>
                    ) : null}
                    <Button
                      variant="unstyled"
                      size="unstyled"
                      type="button"
                      data-testid="studio-composer-attachment-remove"
                      onClick={(event) => {
                        const button = event.currentTarget
                        if (event.detail === 0 && button === document.activeElement) {
                          const chip = button.parentElement
                          const preview = [chip?.nextElementSibling, chip?.previousElementSibling]
                            .map(row => row?.querySelector<HTMLButtonElement>("button:not(:disabled)"))
                            .find(Boolean) ?? input.editorRef?.current
                          removedDocument.current = preview ? { button, preview } : null
                        }
                        input.onRemoveAttachment(attachment.localId)
                      }}
                      disabled={input.removeDisabled === true}
                      className="absolute end-1 top-1 z-[var(--cv-layer-sticky)] inline-flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]/90 text-[var(--cv-fg-secondary)] shadow-[var(--cv-elevation-raised)] transition hover:bg-[var(--cv-surface)] hover:text-[var(--cv-danger)] disabled:cursor-not-allowed"
                      aria-label={studioT("studio.composer.attachmentRemove", { name: attachment.fileName })}
                      title={studioT("studio.core.removeAttachment")}
                    >
                      <X className="size-[calc(var(--cv-icon)*0.75)]" />
                    </Button>
                  </div>
                )
              })}
            </div>
          ) : null}
          {failedImages.length > 0 ? (
            <span role="alert" className="text-platform-caption text-[var(--cv-danger)]">
              {studioT("studio.composer.submit.attachmentsFailed", { count: failedImages.length })}
            </span>
          ) : null}
          {nonImageAttachments.length > 0 ? (
            <div className={`flex flex-wrap items-center gap-2 ${INLINE_CHIP_STRIP_CLASS}`} data-testid="studio-pending-file-attachments">
              {nonImageAttachments.map((attachment) => {
                const canPreviewAttachment = Boolean(attachment.previewUrl)
                const pasteSummary = attachment.largePaste
                  ? formatStudioComposerPasteCardSummary(attachment.largePaste)
                  : null
                const failedUploadLabel = attachment.status === "error"
                  ? studioT("studio.composer.attachmentUploadFailedFor", { name: attachment.fileName })
                  : null
                const failedUploadTitle = failedUploadLabel
                  ? [failedUploadLabel, attachment.error].filter(Boolean).join("\n")
                  : null
                if (attachment.largePaste) {
                  return (
                    <CodevalancheStudioComposerPastedTextCard
                      key={attachment.localId}
                      attachment={attachment}
                      failedUploadLabel={failedUploadLabel}
                      tooltip={failedUploadTitle || `${attachment.fileName} - ${pasteSummary}`}
                      canPreview={canPreviewAttachment}
                      removeDisabled={input.removeDisabled === true}
                      showInTextFieldDisabled={input.showInTextFieldDisabled === true}
                      onPreview={() => input.onPreviewAttachment(attachment)}
                      onRemove={() => input.onRemoveAttachment(attachment.localId)}
                      onShowInTextField={input.onShowAttachmentInTextField
                        ? () => input.onShowAttachmentInTextField?.(attachment)
                        : undefined}
                    />
                  )
                }
                return (
                  <InlineChip
                    key={attachment.localId}
                    fill="soft"
                    standalone
                    tone={attachment.status === "error" ? "danger" : "neutral"}
                    role={canPreviewAttachment ? "button" : undefined}
                    tabIndex={canPreviewAttachment ? 0 : undefined}
                    onClick={(event) => {
                      if (!canPreviewAttachment) return
                      if (event.target instanceof Element && event.target.closest("button")) return
                      input.onPreviewAttachment(attachment)
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return
                      if (!canPreviewAttachment) return
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault()
                        input.onPreviewAttachment(attachment)
                      }
                    }}
                    className={[
                      // Keeps the strip's silhouette: the control radius and no drop shadow, as the hand-drawn chip had.
                      "!rounded-[var(--cv-radius-control)] !shadow-none",
                      "!pe-[calc(var(--cv-icon-lg)+var(--cv-space-2))]",
                      COMPOSER_PREVIEW_CHIP_CLASS,
                      canPreviewAttachment ? COMPOSER_PREVIEW_CHIP_OPENABLE_CLASS : "",
                    ].join(" ")}
                    title={failedUploadTitle || `${attachment.fileName} (${formatAttachmentSize(attachment.sizeBytes)})`}
                    icon={
                      <span
                        aria-hidden="true"
                        className={`${INLINE_CHIP_ICON_GAP_CLASS} inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] align-middle`}
                      >
                        <FileText className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
                      </span>
                    }
                    label={attachment.fileName}
                  >
                    {attachment.status === "uploading" ? (
                      <Spinner className="ms-2 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                    ) : failedUploadLabel ? (
                      <span
                        data-testid="studio-composer-attachment-error"
                        className="ms-2 shrink-0 text-[var(--cv-danger)]"
                      >
                        {studioT("studio.composer.attachmentUploadFailed")}
                      </span>
                    ) : null}
                    <Button
                      variant="unstyled"
                      size="unstyled"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        // Keep Enter on a preview, never on another remove button.
                        const button = event.currentTarget
                        if (event.detail === 0 && button === document.activeElement) {
                          const chip = button.parentElement
                          const preview = [chip?.nextElementSibling, chip?.previousElementSibling]
                            .find(element => element?.getAttribute("role") === "button")
                          removedDocument.current = preview instanceof HTMLElement ? { button, preview } : null
                        }
                        input.onRemoveAttachment(attachment.localId)
                      }}
                      disabled={input.removeDisabled === true}
                      className={COMPOSER_PREVIEW_CHIP_REMOVE_CLASS}
                      aria-label={studioT("studio.composer.attachmentRemove", { name: attachment.fileName })}
                      title={studioT("studio.core.removeAttachment")}
                    >
                      <X className="size-[var(--cv-icon)]" />
                    </Button>
                  </InlineChip>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {input.attachmentCapabilityNotice === "localModelCannotSeeImages" ? (
        <div
          data-testid="attachment-capability-notice"
          className="mb-2 flex items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]"
        >
          <Warning className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
          <span className="min-w-0 flex-1">
            {studioT("studio.core.attachmentLocalModelCannotSeeImages")}
          </span>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            onClick={input.onDismissAttachmentCapabilityNotice}
            className="inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center rounded-full text-[var(--cv-fg-muted)] transition ui-hover-surface"
            aria-label={studioT("studio.core.dismissAttachmentMessage")}
            title={studioT("studio.core.dismiss")}
          >
            <X className="size-[calc(var(--cv-icon)*0.875)]" />
          </Button>
        </div>
      ) : null}
      {input.attachmentFeedback ? (
        <div className="mb-2 flex items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
          <Warning className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
          <span className="min-w-0 flex-1">{input.attachmentFeedback}</span>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            onClick={input.onDismissAttachmentFeedback}
            className="inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center rounded-full text-[var(--cv-fg-muted)] transition ui-hover-surface"
            aria-label={studioT("studio.core.dismissAttachmentMessage")}
            title={studioT("studio.core.dismiss")}
          >
            <X className="size-[calc(var(--cv-icon)*0.875)]" />
          </Button>
        </div>
      ) : null}
    </>
  )
}

function ComposerAttachmentStorageLabel(input: {
  attachment: Pick<CodevalancheStudioChatPendingAttachment, "status" | "id">
  className?: string
}) {
  const { status, id } = input.attachment
  const draft = studioT("studio.remaining.draft")
  const storage = status === "uploading" ? studioT("studio.controls.editor.saving")
    : status === "ready" && id ? studioT("studio.browser.download.status.saved")
    : null
  const label = storage ? `${draft} · ${storage}` : draft
  return (
    <span
      aria-live="polite"
      data-testid="studio-composer-attachment-storage"
      title={label}
      className={`min-w-0 truncate text-platform-caption text-[var(--cv-fg-muted)] ${input.className ?? ""}`}
    >
      {label}
    </span>
  )
}

/**
 * A long paste, as a card (owner, 17 Oct 2026, "like Claude desktop"): a file
 * icon, the paste's first words on ONE truncated line, a fixed maximum width,
 * a small remove "x", and "Show in text field" to turn it back into plain text
 * in the composer. Corners are the --ui-radius-md token (12px; was a 10px literal
 * the radius ratchet forbids), deliberately less round than
 * the pill it replaces. No size/char/line line: the counts stay in the
 * tooltip only, where they describe the file without competing with it.
 *
 * The full text is never in this card; "Show in text field" asks the caller,
 * which owns the draft and the stored file.
 */
function CodevalancheStudioComposerPastedTextCard(input: {
  attachment: CodevalancheStudioChatPendingAttachment
  failedUploadLabel: string | null
  tooltip: string
  canPreview: boolean
  removeDisabled: boolean
  showInTextFieldDisabled: boolean
  onPreview: () => void
  onRemove: () => void
  onShowInTextField?: () => void | Promise<boolean | undefined>
}) {
  const { attachment } = input
  const title = resolveStudioComposerPasteCardTitle(attachment)
  const [reading, setReading] = useState<"idle" | "pending" | "failed">("idle")
  async function restore() {
    if (reading === "pending") return
    setReading("pending")
    const result = await input.onShowInTextField?.()
    setReading(result === false ? "failed" : "idle")
  }
  const titleClass = "min-w-0 flex-1 truncate text-start text-platform-label font-medium text-[var(--cv-fg)]"
  return (
    <div
      role="group"
      data-testid="studio-composer-pasted-text-card"
      data-attachment-state={attachment.status}
      aria-label={input.failedUploadLabel || title}
      title={input.tooltip}
      className="relative flex w-[calc(var(--cv-u)*260)] min-w-0 max-w-full shrink-0 flex-col gap-1 rounded-[var(--ui-radius-md)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] py-2 pe-8 ps-2"
    >
      <div className="flex min-w-0 items-center gap-2">
        <FileText aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
        {input.canPreview ? (
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="studio-composer-pasted-text-title"
            onClick={input.onPreview}
            className={`${titleClass} cursor-pointer hover:underline`}
          >
            {title}
          </Button>
        ) : (
          <span data-testid="studio-composer-pasted-text-title" className={titleClass}>{title}</span>
        )}
        {attachment.status === "uploading" ? (
          <Spinner className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
        ) : null}
      </div>
      {input.failedUploadLabel ? (
        <span data-testid="studio-composer-attachment-error" className="min-w-0 truncate text-platform-caption text-[var(--cv-danger)]">
          {studioT("studio.composer.attachmentUploadFailed")}
        </span>
      ) : input.onShowInTextField ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-composer-pasted-text-show-in-field"
          onClick={restore}
          aria-busy={reading === "pending" || undefined}
          aria-disabled={reading === "pending" || undefined}
          disabled={input.showInTextFieldDisabled ||
            (!attachment.id && resolveStudioComposerPastedAttachmentInlineText(attachment) === null)}
          className="inline-flex min-w-0 items-center gap-1 self-start text-platform-caption text-[var(--cv-fg-secondary)] transition hover:text-[var(--cv-fg)] hover:underline disabled:cursor-not-allowed disabled:opacity-60"
        >
          <span className="truncate">{studioT("studio.composer.pastedText.showInTextField")}</span>
          {reading === "pending" ? <BusyIndicator decorative /> :
            <ChevronRight aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 rtl:-scale-x-100" />}
        </Button>
      ) : null}
      {reading === "failed" ? (
        <span role="alert" className="break-words text-platform-caption text-[var(--cv-danger)]">
          {studioT("studio.composer.attachmentPicker.unreadable", { names: attachment.fileName })}
        </span>
      ) : null}
      <ComposerAttachmentStorageLabel attachment={attachment} />
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        data-testid="studio-composer-attachment-remove"
        onClick={input.onRemove}
        disabled={input.removeDisabled}
        className="absolute end-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition ui-hover-surface hover:text-[var(--cv-danger)] disabled:cursor-not-allowed"
        aria-label={studioT("studio.composer.attachmentRemove", { name: title })}
        title={studioT("studio.core.removeAttachment")}
      >
        <X className="size-[var(--cv-icon)]" />
      </Button>
    </div>
  )
}

export type CodevalancheStudioComposerReferenceChip = {
  /** Canonical spelling; also the removal key. */
  spelling: string
  /** Null when this build's parser refused the spelling. */
  reference: StudioComposerReference | null
  /** A quote whose source message changed under it. */
  stale: boolean
}

/**
 * Reference chips. The label is never hand-formatted here: one function owns
 * how a file, thread, quote or attachment reads in a chip, so the composer and
 * anything else that shows a reference cannot drift apart.
 *
 * A spelling this build cannot read is shown verbatim in an error tone rather
 * than hidden — the submit path refuses the whole prompt on it, so the user has
 * to be able to see and remove it.
 *
 * The chip itself is `lib/ui/inline-chip-styles.ts`, not a class string written
 * here. This strip and the attachment strip above it drew the same pill twice,
 * from two copies that had already drifted — one capped its label at 190px, the
 * other at 220px. Neither copy survives; both now ask for `soft` plus a tone,
 * and the error tone is one entry in one map instead of a ternary per strip.
 */
export function CodevalancheStudioComposerReferenceChips(input: {
  references: readonly CodevalancheStudioComposerReferenceChip[]
  notice: string | null
  disabled: boolean
  onRemoveReference: (spelling: string) => void
}) {
  if (input.references.length === 0 && !input.notice) return null
  return (
    <>
      {input.references.length > 0 ? (
        <div className={`pb-2 ${INLINE_CHIP_STRIP_CLASS}`} data-testid="studio-composer-reference-chips">
          {input.references.map((chip) => {
            const unreadable = chip.reference === null
            const isMissing = unreadable || chip.stale
            const label = chip.reference
              ? formatStudioComposerReferenceChipLabel(chip.reference)
              : chip.spelling
            return (
              <InlineChip
                key={chip.spelling}
                fill="soft"
                standalone
                tone={unreadable || chip.stale ? "danger" : "neutral"}
                className="cv-interactive !rounded-[var(--cv-radius-control)] !shadow-none"
                title={isMissing ? studioT("studio.composer.referenceMissing", { name: chip.spelling }) : chip.spelling}
                data-reference-kind={chip.reference?.kind ?? "unreadable"}
                data-reference-stale={chip.stale ? "true" : "false"}
                icon={<FileText className={INLINE_CHIP_ICON_CLASS} aria-hidden="true" />}
                label={<span className={`font-mono ${unreadable ? "line-through opacity-75" : ""}`}>{label}</span>}
              >
                {chip.stale ? (
                  <span className="ms-2 shrink-0"><span className="shrink-0 text-platform-caption font-medium text-[var(--cv-warning)]">{studioT("studio.core.changed")}</span></span>
                ) : null}
                <Button
                  variant="unstyled"
                  size="unstyled"
                  type="button"
                  onClick={() => input.onRemoveReference(chip.spelling)}
                  disabled={input.disabled}
                  className="cv-composer-reference-remove ms-1 inline-flex size-[var(--cv-icon)] shrink-0 items-center justify-center rounded-full text-[var(--cv-fg-muted)] transition ui-hover-surface disabled:cursor-not-allowed"
                  aria-label={studioT("studio.composer.removeReference", { label })}
                  title={studioT("studio.core.removeReference")}
                >
                  <X className="size-[calc(var(--cv-icon)*0.75)]" />
                </Button>
              </InlineChip>
            )
          })}
        </div>
      ) : null}
      {input.notice ? (
        <div
          role="status"
          data-testid="studio-composer-reference-notice"
          /*
            A quiet card, not a coloured wash. The shared `warning` tone puts
            a 16% amber over the surface AND 65% amber through the text, which
            on a dark composer reads as mud -- and this notice is long, so it
            was a paragraph of mud. The tone belongs on the one glyph that
            carries the meaning; the words stay plain text on the app's own
            surface, where they are legible.
          */
          className="mb-2 flex items-start gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]"
        >
          <Warning className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{input.notice}</span>
        </div>
      ) : null}
    </>
  )
}

/**
 * WHY THE SELECTED MODEL CANNOT RUN, AND WHERE TO FIX IT.
 *
 * Audit 2026-09-11 #13/#16: the reason a connection is not runnable existed in
 * two helpers and reached no user. The composer showed nothing, Send answered
 * "Select an exact account, native harness, and model" about a model the user
 * had just selected, and the only actionable instruction lived in a sentence
 * with no call site.
 *
 * One line, one call to action. It wears the same quiet card as the reference
 * notice above rather than a second visual language for the same idea: a
 * composer-level refusal with a fix beside it.
 */
export function CodevalancheStudioComposerModelNotice(input: {
  reason: string
  /** The provider's own sentence, when it published one; shown only in a language the reader reads. */
  detail: string | null
  onOpenSettings: (() => void) | null
  testId?: string
  /** The action's words when it does something other than open Settings. */
  actionLabel?: string
}) {
  // The provider's own sentence is shown only where it is in the reader's language
  // (or the reader's language is the one it is written in); otherwise the reason above stands alone.
  const detail = localizeCodevalancheFailureReason(input.detail, studioT)
  return (
    <div
      role="status"
      data-testid={input.testId ?? "studio-composer-model-notice"}
      className="mb-2 flex items-start gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]"
    >
      <Warning className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 flex-1">
        <span className="block">{input.reason}</span>
        {detail ? (
          <span
            className="mt-1 block text-[var(--cv-fg-muted)]"
            data-testid="studio-composer-model-notice-detail"
          >
            {detail}
          </span>
        ) : null}
      </span>
      {input.onOpenSettings ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={input.onOpenSettings}
          data-testid="studio-composer-model-notice-action"
          className="shrink-0 rounded-[var(--cv-radius-control)] px-2 py-0 font-medium text-[var(--cv-fg)] underline underline-offset-2 transition ui-hover-surface"
        >
          {input.actionLabel ?? studioT("studio.onboarding.models.action.openSettings")}
        </Button>
      ) : null}
    </div>
  )
}

/**
 * The pick half of an `@` / `#` trigger round trip. Deliberately tiny: it lists
 * what the composer already holds, and the caller replaces the open token with
 * the chosen label through `replaceStudioComposerTriggerToken`.
 */
export function CodevalancheStudioComposerReferenceMenu(input: {
  trigger: "@" | "#"
  attachments: readonly CodevalancheStudioChatPendingAttachment[]
  onPick: (attachment: CodevalancheStudioChatPendingAttachment) => void
  onDismiss: () => void
}) {
  const pickable = input.attachments.filter((attachment) => attachment.status === "ready")
  return (
    <TransientPanel onDismiss={input.onDismiss}><div
      role="listbox"
      aria-label={studioT("studio.core.composerReferences")}
      data-testid="studio-composer-reference-menu"
      className="cv-surface-enter absolute bottom-[calc(100%+0.5rem)] left-0 z-40 max-h-72 w-[min(calc(var(--cv-u)*384),calc(100vw-2rem))] overflow-y-auto rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-2 shadow-xl"
    >
      {pickable.length > 0 ? (
        pickable.map((attachment) => (
          <Button
            key={attachment.localId}
            variant="native"
            size="unstyled"
            type="button"
            role="option"
            aria-selected={false}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              event.preventDefault()
              input.onPick(attachment)
            }}
            className="flex min-h-[var(--cv-control-md)] w-full items-center gap-2 rounded-[var(--cv-radius-control)] px-2 py-2 text-left text-platform-caption text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface"
          >
            <FileText className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="min-w-0 flex-1 truncate">{attachment.fileName}</span>
          </Button>
        ))
      ) : (
        <div className="px-3 py-2 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.core.attachAFileFirstThereIsNothingToReferenceYet")}
        </div>
      )}
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        onClick={input.onDismiss}
        className="mt-1 w-full rounded-[var(--cv-radius-control)] px-2 py-1 text-left text-platform-caption text-[var(--cv-fg-muted)] ui-hover-surface"
      >
        {studioT("studio.core.dismiss")}
      </Button>
    </div></TransientPanel>
  )
}

export function CodevalancheStudioComposerAddMenu(input: {
  mixChoice?: import("../../../lib/ai/codevalancheProviderContracts").CodevalancheRunModelChoice | null
  projectActions?: ProjectActionTarget
  plugins?: ComposerPlugins
  fileInputRef: RefObject<HTMLInputElement | null>
  folderInputRef: RefObject<HTMLInputElement | null>
  disabled: boolean
  /**
   * Why "Add folder" is unavailable, or null when it is. A running turn is not
   * a reason (owner, 11 Oct 2026): like a file, a folder added during a run
   * joins the conversation for its next turn and leaves the live one alone.
   */
  folderDisabledReason?: string | null
  /**
   * Reason the FILE-attachment items are unavailable, or null when they are.
   * Separate from `disabled` on purpose: the add menu also carries slash
   * commands, AI context and the create submenu, and none of those depend on
   * whether the selected model can read an attachment.
   */
  attachmentsDisabledReason: string | null
  /**
   * Opens the file / folder picker (Q64). In the desktop app this is the
   * shell's dialog, owned by the Studio window; the hidden inputs below remain
   * only for the web preview, which the caller routes to itself.
   */
  onOpenAttachmentPicker: (kind: "files" | "folder") => void
  onAddFolder: () => void
  onAddAttachmentFiles: (files: FileList | File[]) => void
  onOpenSlashCommandMenu: () => void
  /**
   * Reason the slash-command entry cannot do anything, or null when it can.
   * The menu is built from the selected harness's declared commands, and a
   * harness that declares none used to leave this entry live with nothing
   * behind it (D25).
   */
  slashCommandsDisabledReason: string | null
  side?: "top" | "bottom"
}) {
  const connectBrowser = useConnectBrowser()
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [actionScope, setActionScope] = useState<string | null>(null)
  const mix = useStudioMixLaunch(input.projectActions?.scope)
  // Let the menu return focus to + before the native dialog remembers its opener.
  const [mixLaunch, setMixLaunch] = useState<"idle" | "afterMenu">("idle")
  const mixWaitingForMenu = mixLaunch === "afterMenu"
  const { translator } = useCodevalancheStudioLocalization()
  const [picker, setPicker] = useState<string | null>(null)
  const scope = input.plugins && !input.disabled
    ? JSON.stringify([input.plugins.workspaceId, input.plugins.conversationId, input.plugins.harness]) : null
  return (
    <>
      <Input
        ref={input.fileInputRef}
        type="file"
        aria-label={studioT("studio.core.attachFiles")}
        accept="image/png,image/jpeg,image/webp,image/svg+xml,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,application/json,.svg,.pdf,.docx,.txt,.md,.markdown,.json,.yaml,.yml,.xml,.csv,.log,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.css,.html,.sql,.toml,.mp4,.mov,.webm"
        multiple
        className="hidden"
        onChange={(event) => {
          if (event.currentTarget.files?.length) {
            input.onAddAttachmentFiles(event.currentTarget.files)
          }
          event.currentTarget.value = ""
        }}
      />
      <Input
        ref={input.folderInputRef}
        type="file"
        aria-label={studioT("studio.core.attachFolder")}
        multiple
        className="hidden"
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(event) => {
          if (event.currentTarget.files?.length) {
            input.onAddAttachmentFiles(event.currentTarget.files)
          }
          event.currentTarget.value = ""
        }}
      />
      <DropdownMenu open={addMenuOpen} onOpenChange={setAddMenuOpen}>
        <SimpleTooltip label={studioT("studio.core.addFilesAndMore")} variant="surface" suppressed={addMenuOpen || mix.active}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            disabled={input.disabled}
            aria-label={studioT("studio.core.openAddMenu")}
            className={`inline-flex size-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors ui-hover-surface ${addMenuOpen ? "bg-[var(--cv-surface-hover)] text-[var(--codevalanche-neutral-900)]" : ""}`}
          >
            <Plus className="size-[var(--cv-icon)]" />
          </Button>
        </DropdownMenuTrigger>
        </SimpleTooltip>
        <DropdownMenuContent presentation="compact" align="start" side={input.side ?? "top"} sideOffset={5}
          onCloseAutoFocus={() => setMixLaunch("idle")} className="w-[min(calc(var(--cv-u)*184),calc(100vw-var(--cv-space-8)))]">
          <DropdownMenuItem
            {...composerAddMenuOffProps(
              input.attachmentsDisabledReason,
              () => input.onOpenAttachmentPicker("files"),
            )}
          >
            <Paperclip className={COMPOSER_ADD_MENU_ICON_CLASS} />
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{studioT("studio.core.addPhotosFiles")}</span>
            {input.attachmentsDisabledReason ? (
              <span className={COMPOSER_ADD_MENU_META_CLASS}>{input.attachmentsDisabledReason}</span>
            ) : null}
          </DropdownMenuItem>
          <DropdownMenuItem
            {...composerAddMenuOffProps(input.folderDisabledReason ?? null, input.onAddFolder)}
            disabled={input.disabled}
          >
            <Folder className={COMPOSER_ADD_MENU_ICON_CLASS} />
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{studioT("studio.core.addFolder")}</span>
            {input.folderDisabledReason ? (
              <span className={COMPOSER_ADD_MENU_META_CLASS}>{input.folderDisabledReason}</span>
            ) : null}
          </DropdownMenuItem>
          <DropdownMenuItem
            {...composerAddMenuOffProps(
              input.slashCommandsDisabledReason,
              input.onOpenSlashCommandMenu,
            )}
          >
            <Braces className={COMPOSER_ADD_MENU_ICON_CLASS} />
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{studioT("studio.core.slashCommands")}</span>
            {input.slashCommandsDisabledReason ? (
              <span className={COMPOSER_ADD_MENU_META_CLASS}>{input.slashCommandsDisabledReason}</span>
            ) : null}
          </DropdownMenuItem>
          {!input.disabled && input.projectActions ? <DropdownMenuItem data-testid="project-actions-open"
            onSelect={() => setActionScope(input.projectActions?.scope ?? null)}>
            <FileText className={COMPOSER_ADD_MENU_ICON_CLASS}/>
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{studioT("studio.projectActions.title")}</span>
          </DropdownMenuItem> : null}
          {connectBrowser && <DropdownMenuItem onSelect={connectBrowser}>
            <Globe className={COMPOSER_ADD_MENU_ICON_CLASS}/>
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{studioT("studio.connectedBrowser.title")}</span>
          </DropdownMenuItem>}
          {!input.disabled && input.projectActions && (mix.open || mix.prepare) ? <DropdownMenuItem data-testid="clip-editor-open"
            onSelect={() => {
              if (mix.prepare) mix.prepare(input.projectActions?.editor.current?.value ?? "")
              else { setMixLaunch("afterMenu"); mix.open?.() }
            }}>
            <Film className={COMPOSER_ADD_MENU_ICON_CLASS}/>
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{mix.prepare ? [studioT("studio.video.name"), studioT("studio.mix.assistant.prepare")].join(" · ") : studioT("studio.video.name")}</span>
          </DropdownMenuItem> : null}
          {scope ? <DropdownMenuItem onSelect={() => setPicker(scope)}>
            <Puzzle className={COMPOSER_ADD_MENU_ICON_CLASS}/>
            <span className={COMPOSER_ADD_MENU_LABEL_CLASS}>{settingsT("settings.plugins.title")}</span>
          </DropdownMenuItem> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {!input.disabled && input.projectActions && actionScope === input.projectActions.scope ?
        <ProjectActions {...input.projectActions} onClose={() => setActionScope(null)} /> : null}
      {input.projectActions && mix.active && !mixWaitingForMenu ?
        <Suspense fallback={<BusyIndicator decorative />}><VideoEditor key={input.projectActions.scope} locale={translator.locale} scope={input.projectActions.scope}
          modelChoice={input.mixChoice} onClose={mix.close} /></Suspense> : null}
      {input.plugins && scope && picker === scope ? <CodevalancheStudioComposerPluginPicker
        key={scope} {...input.plugins} close={() => setPicker(null)}/> : null}
    </>
  )
}
