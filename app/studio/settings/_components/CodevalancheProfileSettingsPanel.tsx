"use client"
import { CARD_INSET_CLASS, CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT, formatCodevalancheStudioNumber } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../../lib/localization/codevalancheStudioLocalization.ts"


/**
 * CodevalancheProfileSettingsPanel — Settings -> Profile.
 *
 * A stats surface is the one settings page where a rendering shortcut becomes a
 * FALSE CLAIM about the user, so three rules shape every branch below:
 *
 *   1. Absent is not zero. A figure Codevalanche never measured renders as `—` with
 *      a reason, never as `0`. A measured zero renders as `0`. The model tags
 *      which one it is; this file only has to not flatten the tag.
 *   2. The first render must not lie. The ledger scan lands in two stages, so a
 *      tile whose figure is only final at stage `full` shows a SKELETON during
 *      the `core` render — not a partial sum, and not a zero.
 *   3. An empty ledger says so in words. A grid of zero tiles and a field of
 *      grey squares both read as "you were idle", which is a different and
 *      wrong claim.
 *
 * Every decision that is not JSX lives in `codevalancheProfileSettingsModel.ts`,
 * which `node --test` can reach. This file lays those decisions out.
 *
 * The provider rows render `ProviderOptionLabel`, the SHARED mark+label pair.
 * There is deliberately no provider glyph or vendor-name table in this file:
 * the last four surfaces that grew their own ended up disagreeing about which
 * vendor an account belonged to, and Settings showed some rows with a brand
 * mark and some without.
 */

import { useEffect, useRef, useState, type ChangeEvent } from "react"
import { Check, Pencil, X } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { CodevalancheProfileActivityHeatmap } from "../../_components/CodevalancheProfileActivityHeatmap.tsx"
import { ProviderOptionLabel } from "../../_components/ProviderIcon.tsx"
import { CodevalancheProfileShareDialog } from "./CodevalancheProfileShareDialog.tsx"
import {
  buildCodevalancheProfileSettingsModel,
  describeCodevalancheProfileProvider,
  formatCompactCount,
  resolveCodevalancheProfileAvatar,
  type CodevalancheProfileIdentity,
  type CodevalancheProfileProviderModel,
  type CodevalancheProfileProviderRow,
  type CodevalancheProfileSnapshot,
  type CodevalancheProfileTile,
  type CodevalancheProfileTileValue,
  CODEVALANCHE_PROFILE_DISPLAY_NAME_MAX,
  CODEVALANCHE_PROFILE_HANDLE_MAX,
} from "../../_components/codevalancheProfileSettingsModel.ts"
import {
  acceptCodevalancheProfileAvatarImage,
  beginCodevalancheProfileAvatarRead,
  beginCodevalancheProfileScopedEdit,
  cancelCodevalancheProfileScopedEdit,
  commitCodevalancheProfileScopedEdit,
  createCodevalancheProfileScopedEditState,
  editCodevalancheProfileScopedDraft,
  removeCodevalancheProfileAvatarImage,
  reportCodevalancheProfileAvatarError,
  restoreCodevalancheProfileScopedEditAfterFailedSave,
  synchronizeCodevalancheProfileEditScope,
  validateCodevalancheProfileAvatarFile,
} from "../../_components/codevalancheProfileEditModel.ts"
import { CODEVALANCHE_PROFILE_AVATAR_TOKENS } from "../../_components/codevalancheProfileAvatarTokens.ts"
import type { CodevalancheProfileCoverage, CodevalancheProfileInsights } from "@/lib/ai-usage/codevalancheProfileApi.ts"
import { codevalancheProfileModelLabel, describeCodevalancheProfileCoverage, isCodevalancheProfileModelUncounted } from "./codevalancheProfileCoverage"
import { formatCodevalancheProfileShareDays } from "./codevalancheProfileShare"
import type { CodevalancheProfileModelUsage } from "@/lib/ai-usage/codevalancheProfileStats.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles.ts"
import type { CodevalancheTimestampFormat } from "@/lib/ui/theme-state.ts"
import {
  formatCodevalancheSettingsHourBucket,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization"

function joinClassNames(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((value): value is string => Boolean(value) && value !== "").join(" ")
}

/* ------------------------------------------------------------------ *
 * Value rendering — where absent, pending and zero stay three things.
 * ------------------------------------------------------------------ */

function CodevalancheProfileStatValue(input: { value: CodevalancheProfileTileValue; className?: string }) {
  const { value } = input
  if (value.kind === "pending") {
    // A skeleton, not a number: the figure has not been computed, and printing
    // anything here would be a claim the second pass has not yet supported.
    // The bone was pinned to `--ui-bg-surface-2`, which IS the colour of the
    // card it sits on in dark mode — the ghost was very nearly invisible there.
    // `.cv-skeleton` mixes against the border token per theme instead.
    //
    // The per-tile live region is deliberately KEPT here, unlike in the compact
    // strip above: these tiles settle independently and each carries its own
    // `srLabel`, so collapsing them would need a busy state on the tile grid
    // that knows which tiles are still pending. That is a real change to the
    // Profile model, not a loading-treatment change, so it is left as a
    // follow-up rather than half-done here.
    return (
      <span
        className={joinClassNames("cv-skeleton block h-4 w-14 rounded-[var(--cv-radius-control)]", input.className)}
        role="status"
        aria-label={value.srLabel}
        data-stat-state="pending"
      />
    )
  }
  if (value.kind === "absent") {
    return (
      <span
        className={joinClassNames(
          "text-platform-body font-semibold text-[var(--cv-fg-muted)]",
          input.className,
        )}
        title={value.reason}
        aria-label={value.srLabel}
        data-stat-state="absent"
      >
        {value.display}
      </span>
    )
  }
  return (
    <span
      className={joinClassNames(
        "text-platform-body font-semibold tabular-nums text-[var(--cv-fg)]",
        input.className,
      )}
      title={value.exact}
      data-stat-state="value"
    >
      {value.display}
    </span>
  )
}

export function CodevalancheProfileStatTile(input: { tile: CodevalancheProfileTile }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1 px-4 py-3"
      data-stat-tile={input.tile.id}
      title={input.tile.help}
    >
      <CodevalancheProfileStatValue value={input.tile.value} />
      <span className="truncate text-platform-caption text-[var(--cv-fg-muted)]">
        {input.tile.label}
      </span>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Identity header, with viewing and editing kept apart.
 * ------------------------------------------------------------------ */

function CodevalancheProfileIdentityHeader(input: {
  identity: CodevalancheProfileIdentity | null | undefined
  /** Resolves false when the settings writer refused the save. */
  onIdentityChange?: (next: CodevalancheProfileIdentity) => void | Promise<boolean>
  snapshot: CodevalancheProfileSnapshot
  peakDayTokens?: number | null
  topProvider?: CodevalancheProfileInsights["topProvider"]
}) {
  const [editorState, setEditorState] = useState(() => createCodevalancheProfileScopedEditState(input.identity))
  const [shareOpen, setShareOpen] = useState(false)
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null)
  const avatarReadRef = useRef(0)
  const identityRef = useRef(input.identity)
  identityRef.current = input.identity
  /** The last Save of each account; an older one's refusal has nothing left to restore. */
  const lastSaveRef = useRef<Record<string, number>>({})

  // Re-seed only when the STORED identity really changed upstream. Without the
  // guard, a parent re-render mid-edit would throw away what the user is typing.
  const storedKey = [
    input.identity?.displayName ?? "",
    input.identity?.scopeKey ?? "signed-out",
    input.identity?.handle ?? "",
    input.identity?.avatarInitials ?? "",
    input.identity?.avatarImageDataUrl ?? "",
    input.identity?.avatarColorToken ?? "",
    input.identity?.avatarUsesInitials === true ? "initials" : "image",
  ].join("\u0000")
  useEffect(() => {
    setEditorState((current) => synchronizeCodevalancheProfileEditScope(current, input.identity))
  }, [storedKey])

  const editState = editorState.editState
  const avatar = resolveCodevalancheProfileAvatar(editState.editing ? editState.draft : editState.stored)

  function commit() {
    const beforeCommit = editorState
    const next = commitCodevalancheProfileScopedEdit(editorState)
    const save = (lastSaveRef.current[beforeCommit.scopeKey] ?? 0) + 1
    lastSaveRef.current[beforeCommit.scopeKey] = save
    setEditorState(next)
    const saved = input.onIdentityChange?.(next.editState.stored)
    if (saved && typeof saved.then === "function") {
      void saved.then((ok) => {
        if (ok || lastSaveRef.current[beforeCommit.scopeKey] !== save) return
        setEditorState((current) => restoreCodevalancheProfileScopedEditAfterFailedSave(beforeCommit, current, identityRef.current))
      })
    }
  }

  function changeAvatarPhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const validationError = validateCodevalancheProfileAvatarFile(file)
    if (validationError) {
      setEditorState((current) => reportCodevalancheProfileAvatarError(current, validationError))
      return
    }
    const readGuard = { scopeKey: editorState.scopeKey, avatarReadId: ++avatarReadRef.current }
    setEditorState((current) => beginCodevalancheProfileAvatarRead(current, readGuard))
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setEditorState((current) => reportCodevalancheProfileAvatarError(current, studioT("studio.componentCopy.avatarReadFailed"), readGuard))
        return
      }
      setEditorState((current) => acceptCodevalancheProfileAvatarImage(current, reader.result as string, readGuard))
    }
    reader.onerror = () => setEditorState((current) => reportCodevalancheProfileAvatarError(current, studioT("studio.componentCopy.avatarReadFailed"), readGuard))
    reader.readAsDataURL(file)
  }

  return (
    <header className="flex min-w-0 flex-col items-center text-center">
      <div className="mb-4 flex w-full justify-end gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={() => setShareOpen(true)} data-testid="codevalanche-profile-share">
          {settingsT("common.share")}</Button>
        {!editState.editing ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => setEditorState((current) => beginCodevalancheProfileScopedEdit(current))}
            data-testid="codevalanche-profile-edit"
          >
            <Pencil className="size-[var(--cv-icon)]" aria-hidden />
            {settingsT("common.edit")}</Button>
        ) : null}
      </div>
      <span
        className="flex h-16 w-[calc(var(--cv-u)*64)] shrink-0 items-center justify-center overflow-hidden rounded-[var(--cv-radius-pill)] text-platform-body-lg font-semibold text-[var(--cv-accent-contrast)]"
        // The avatar palette includes bright cyan, magenta, green and amber.
        // White initials directly on those hues fail normal-text contrast, and
        // the account accent may be user-authored. Retain the chosen hue while
        // darkening the fill to a surface on which the white contrast token is
        // honest in both themes.
        style={{ backgroundColor: `color-mix(in srgb, ${avatar.colorVar} 60%, black)` }}
        data-profile-avatar-token={avatar.colorToken}
        aria-hidden="true"
      >
        {avatar.imageUrl ? <img src={avatar.imageUrl} alt="" className="h-full w-full object-cover" /> : avatar.initials}
      </span>

      {editState.editing ? (
        <div className="mt-4 flex w-full max-w-sm flex-col gap-2 text-left">
          <div className="flex items-center justify-center gap-2">
            <Input variant="bare" key={editorState.fileInputRevision} ref={avatarFileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={changeAvatarPhoto} />
            <Button type="button" size="sm" variant="secondary" onClick={() => avatarFileInputRef.current?.click()}>{settingsT("settings.profile.choosePhoto")}</Button>
            {avatar.imageUrl ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditorState((current) => removeCodevalancheProfileAvatarImage(current))}>{settingsT("common.remove")}</Button>
            ) : null}
          </div>
          {editorState.avatarError ? <CodevalancheProfileAvatarErrorNotice message={editorState.avatarError} /> : null}
          {editorState.saveFailed ? (
            <p role="alert" data-testid="codevalanche-profile-save-failed" className="text-center text-platform-caption text-[var(--cv-danger)]">
              {settingsT("settings.profile.notSaved")}</p>
          ) : null}
          <div className="flex justify-center gap-2" aria-label={settingsT("settings.profile.avatarColor")}>
            {CODEVALANCHE_PROFILE_AVATAR_TOKENS.map((token) => (
              <Button variant="native" size="unstyled"
                key={token}
                type="button"
                className="h-6 w-6 rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)]"
                style={{ backgroundColor: `var(${token})` }}
                aria-label={settingsT("settings.profile.useCodevalancheAvatarColor", { codevalanche: token.replace("--codevalanche-", "") })}
                aria-pressed={avatar.colorToken === token}
                onClick={() => setEditorState((current) => editCodevalancheProfileScopedDraft(current, { avatarColorToken: token }))}
              />
            ))}
          </div>
          <label className="block min-w-0">
            <span className="mb-1 block text-platform-caption font-medium text-[var(--cv-fg-muted)]">
              {settingsT("settings.profile.displayName")}
              <span aria-hidden="true" className="float-end">{formatCodevalancheStudioNumber(editState.draft.displayName.length)} / {formatCodevalancheStudioNumber(CODEVALANCHE_PROFILE_DISPLAY_NAME_MAX)}</span>
            </span>
            <Input variant="strong"
              className="h-[var(--cv-control-md)] text-platform-caption font-medium"
              value={editState.draft.displayName}
              maxLength={CODEVALANCHE_PROFILE_DISPLAY_NAME_MAX}
              placeholder="Codevalanche"
              data-testid="codevalanche-profile-name-input"
              onChange={(event) =>
                setEditorState((current) =>
                  editCodevalancheProfileScopedDraft(current, { displayName: event.target.value }),
                )
              }
            />
          </label>
          <label className="block min-w-0">
            <span className="mb-1 block text-platform-caption font-medium text-[var(--cv-fg-muted)]">
              {settingsT("settings.profile.handle")}
              <span aria-hidden="true" className="float-end">{formatCodevalancheStudioNumber(editState.draft.handle.length)} / {formatCodevalancheStudioNumber(CODEVALANCHE_PROFILE_HANDLE_MAX)}</span>
            </span>
            <Input variant="strong"
              className="h-[var(--cv-control-md)] text-platform-caption font-medium"
              value={editState.draft.handle}
              maxLength={CODEVALANCHE_PROFILE_HANDLE_MAX}
              placeholder={settingsT("settings.profile.codevalanche")}
              data-testid="codevalanche-profile-handle-input"
              onChange={(event) =>
                setEditorState((current) =>
                  editCodevalancheProfileScopedDraft(current, { handle: event.target.value }),
                )
              }
            />
          </label>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              onClick={commit}
              disabled={!editState.canCommit}
              data-testid="codevalanche-profile-save"
            >
              <Check className="size-[var(--cv-icon)]" aria-hidden />
              {settingsT("common.save")}</Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setEditorState((current) => cancelCodevalancheProfileScopedEdit(current))}
              data-testid="codevalanche-profile-cancel"
            >
              <X className="size-[var(--cv-icon)]" aria-hidden />
              {settingsT("common.cancel")}</Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex min-w-0 flex-col items-center gap-2">
          <div className="min-w-0">
            <div
              className="truncate text-platform-h3 font-semibold text-[var(--cv-fg)]"
              data-testid="codevalanche-profile-name"
            >
              {editState.stored.displayName}
            </div>
            <div className="mt-1 flex items-center justify-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
              <span className="truncate" data-testid="codevalanche-profile-handle">{editState.stored.handle}</span>
              <span aria-hidden>·</span>
              <span className="rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] px-2 py-0 text-platform-caption">Codevalanche</span>
            </div>
          </div>
        </div>
      )}
      <CodevalancheProfileShareDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        snapshot={input.snapshot}
        identity={editState.stored}
        peakDayTokens={input.peakDayTokens}
        topProvider={input.topProvider}
      />
    </header>
  )
}

/* ------------------------------------------------------------------ *
 * Providers.
 * ------------------------------------------------------------------ */

function CodevalancheProfileProviderRowView(input: {
  row: CodevalancheProfileProviderRow
  basisLabel: string
}) {
  const { row } = input
  return (
    <li
      className="flex min-w-0 items-center justify-between gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0"
      data-provider-row={row.rawDriverId}
    >
      {/* Decorative mark: the provider's own name is the text beside it, so an
          accessible name here would make a screen reader announce it twice. */}
      <ProviderOptionLabel
        provider={row.driverId}
        label={row.label}
        detail={row.detail}
        className="text-platform-caption font-medium text-[var(--cv-fg)]"
      />
      <span className="flex shrink-0 items-center gap-3">
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">
          {row.shareDisplay} {input.basisLabel}
        </span>
        <CodevalancheProfileStatValue value={row.tokensValue} className="text-platform-caption" />
      </span>
    </li>
  )
}

function CodevalancheProfileProvidersSection(input: { model: CodevalancheProfileProviderModel; onRetry: () => void }) {
  const { model } = input
  if (model.state === "pending") {
    return (
      <div
        className="rounded-[var(--cv-radius-panel)] border border-dashed border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-6 text-center text-platform-caption text-[var(--cv-fg-muted)]"
        data-providers-state="pending"
        aria-busy="true"
      >
        <LoadingState label={model.message} />
      </div>
    )
  }
  if (model.state === "empty") {
    return (
      <div
        className={`cv-card px-4 py-6 text-center text-platform-caption text-[var(--cv-fg-muted)] ${CARD_SURFACE_CLASS}`}
        data-providers-state="empty"
      >
        <EmptyState message={model.message} actionLabel={settingsT("common.refresh")} onAction={input.onRetry} />
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3" data-providers-state="ready">
      <div
        className={`flex min-w-0 items-center justify-between gap-3 px-4 py-3 ${CARD_INSET_CLASS}`}
        data-testid="codevalanche-profile-top-provider"
      >
        <span className="flex min-w-0 flex-col gap-1">
          <span className="text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.profile.mostUsedProvider")}</span>
          <ProviderOptionLabel
            provider={model.top.driverId}
            label={model.top.label}
            detail={model.top.detail}
            tone="header"
            className="text-platform-body font-semibold text-[var(--cv-fg)]"
          />
        </span>
        <span className="shrink-0 text-platform-caption tabular-nums text-[var(--cv-fg-muted)]">
          {model.top.shareDisplay} {model.basisLabel}
        </span>
      </div>

      <ul className={`cv-card overflow-hidden ${CARD_SURFACE_CLASS}`}>
        {model.rows.map((row) => (
          <CodevalancheProfileProviderRowView
            key={row.rawDriverId}
            row={row}
            basisLabel={model.basisLabel}
          />
        ))}
      </ul>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * The panel.
 * ------------------------------------------------------------------ */

export function CodevalancheProfileSettingsPanel(input: {
  snapshot: CodevalancheProfileSnapshot
  identity?: CodevalancheProfileIdentity | null
  onIdentityChange?: (next: CodevalancheProfileIdentity) => void | Promise<boolean>
  onRetry: () => void
  models?: readonly CodevalancheProfileModelUsage[]
  insights?: CodevalancheProfileInsights
  coverage?: CodevalancheProfileCoverage
}) {
  const model = buildCodevalancheProfileSettingsModel(input.snapshot)
  const { state: appearanceState } = useCodevalancheAppearance()

  if (input.snapshot.kind === "loading") {
    return (
      <div className={SETTINGS_PAGE_CLASS} data-testid="codevalanche-profile-settings" data-profile-state="loading">
        {/* #135: titled like every other Settings page, with its menu name. */}
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.navigation.profile")}</h2>
        <CodevalancheProfileIdentityHeader
          identity={input.identity}
          onIdentityChange={input.onIdentityChange}
          snapshot={input.snapshot}
          peakDayTokens={input.insights?.peakDay?.tokens}
          topProvider={input.insights?.topProvider}
        />
        <CodevalancheProfileLoadingState />
      </div>
    )
  }

  if (input.snapshot.kind === "unavailable") {
    return (
      <div className={SETTINGS_PAGE_CLASS} data-testid="codevalanche-profile-settings" data-profile-state="unavailable">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.navigation.profile")}</h2>
        <CodevalancheProfileIdentityHeader
          identity={input.identity}
          onIdentityChange={input.onIdentityChange}
          snapshot={input.snapshot}
          peakDayTokens={input.insights?.peakDay?.tokens}
          topProvider={input.insights?.topProvider}
        />
        <ErrorState message={input.snapshot.reason} retryLabel={settingsT("common.retry")} onRetry={input.onRetry} testId="codevalanche-profile-load-error" />
      </div>
    )
  }

  return (
    <div className={SETTINGS_PAGE_CLASS} data-testid="codevalanche-profile-settings" data-profile-state={model.state}>
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.navigation.profile")}</h2>
      <CodevalancheProfileIdentityHeader
        identity={input.identity}
        onIdentityChange={input.onIdentityChange}
        snapshot={input.snapshot}
        peakDayTokens={input.insights?.peakDay?.tokens}
        topProvider={input.insights?.topProvider}
      />

      <p className="sr-only" data-testid="codevalanche-profile-summary">
        {model.summary}
      </p>

      {model.notice === null ? null : (
        <div
          className="sr-only"
          data-testid="codevalanche-profile-notice"
        >
          {model.notice}
        </div>
      )}

      <CodevalancheProfileDonorStatStrip snapshot={input.snapshot} insights={input.insights} />

      {input.coverage ? (
        <div className="flex flex-col gap-1 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-profile-coverage">
          {describeCodevalancheProfileCoverage(input.coverage).map((note) => <p key={note}>{note}</p>)}
        </div>
      ) : null}

      {/* Compatibility telemetry for the existing rendering contract. The
          donor-visible strip above owns layout and labels. */}
      {model.showTiles ? (
        <div hidden data-testid="codevalanche-profile-tiles">
          {model.tiles.map((tile) => <CodevalancheProfileStatTile key={tile.id} tile={tile} />)}
        </div>
      ) : null}

      <section className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.profile.activity")}</h3>
        <CodevalancheProfileActivityHeatmap model={model.heatmap} onRetry={input.onRetry} />
      </section>

      <section hidden aria-hidden="true">
        <CodevalancheProfileProvidersSection model={model.providers} onRetry={input.onRetry} />
      </section>

      <div className="grid gap-x-8 gap-y-6 md:grid-cols-2">
        <CodevalancheProfileInsightsSection insights={input.insights} providers={model.providers} timestampFormat={appearanceState.timestampFormat} />

      </div>
      <CodevalancheProfileModelsSection models={input.models} onRetry={input.onRetry} />
    </div>
  )
}

/**
 * The profile activity ghost.
 *
 * Structurally unchanged — same stat strip, same 28 px card, same two 40 px
 * panels. What changed is that the nine bones were hand-rolled
 * `animate-pulse` spans pinned to `--ui-bg-surface-2`, which on a dark card
 * is the SAME colour as the card behind them: the ghost was very nearly
 * invisible in dark mode. They now come from the platform bone, whose colour
 * is mixed against the border token in each theme.
 */
function CodevalancheProfileLoadingState() {
  return (
    <LoadingState label={settingsT("settings.common.loadingProfileActivity")}><SkeletonRegion
      label={settingsT("settings.common.loadingProfileActivity")}
      className="space-y-6"
      data-testid="codevalanche-profile-loading"
    >
      <div className="grid grid-cols-2 gap-1 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-border-subtle)] sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className="flex h-[58px] flex-col items-center justify-center gap-2 bg-[var(--cv-surface)]">
            <Skeleton className="h-4 w-12 rounded-[var(--cv-radius-control)]" />
            <Skeleton className="h-3 w-[calc(var(--cv-u)*80)] rounded-[var(--cv-radius-control)]" />
          </div>
        ))}
      </div>
      <Skeleton className="h-28 w-full rounded-[var(--cv-radius-panel)]" />
      <div className="grid gap-6 md:grid-cols-2">
        <Skeleton className="h-40 w-full rounded-[var(--cv-radius-panel)]" />
        <Skeleton className="h-40 w-full rounded-[var(--cv-radius-panel)]" />
      </div>
    </SkeletonRegion></LoadingState>
  )
}

export function CodevalancheProfileAvatarErrorNotice(input: { message: string }) {
  return (
    <p
      className="text-center text-platform-caption text-[var(--cv-danger)]"
      role="alert"
      aria-live="assertive"
      data-testid="codevalanche-profile-avatar-error"
    >
      {input.message}
    </p>
  )
}

/**
 * One cell of the donor stat strip: a figure (or its bone) over its label.
 *
 * This is a component and not a `const cells = values.map(...)` on purpose.
 * The Settings localization scanner treats a variable that is rendered as a
 * JSX child as VISIBLE COPY and reports every string literal in its
 * initializer, class names included. Keeping the shape in a component keeps
 * the class names where the scanner expects them — in JSX attributes — while
 * still defining the cell exactly once for both arms of the strip.
 */
function CodevalancheProfileDonorStatCells(input: {
  values: readonly [string, string | null][]
}) {
  return (
    <>
      {input.values.map(([label, value]) => (
        <div key={label} className="flex flex-col items-center gap-1 px-3 py-3">
          {value === null ? (
            <Skeleton className="h-4 w-12 rounded-[var(--cv-radius-control)]" />
          ) : (
            <span className="text-platform-caption font-normal tabular-nums text-[var(--cv-fg)]">{value}</span>
          )}
          <span className="text-platform-caption font-normal text-[var(--cv-fg-muted)]">{label}</span>
        </div>
      ))}
    </>
  )
}

function CodevalancheProfileDonorStatStrip(input: {
  snapshot: CodevalancheProfileSnapshot
  insights?: CodevalancheProfileInsights
}) {
  const readySnapshot = input.snapshot.kind === "ready" ? input.snapshot : null
  const ready = readySnapshot !== null
  const full = readySnapshot?.stage === "full"
  const stats = readySnapshot?.stats ?? null
  const unavailable = input.snapshot.kind === "unavailable"
  const values: readonly [string, string | null][] = [
    [studioT("studio.profile.lifetimeTokens"), full ? formatNullableCompact(stats?.totalTokens) : unavailable ? "—" : null],
    [studioT("studio.profile.peakDay"), full ? formatNullableCompact(input.insights?.peakDay?.tokens) : unavailable ? "—" : null],
    [studioT("studio.profile.totalPrompts"), full ? formatNullableNumber(input.insights?.totalPrompts) : unavailable ? "—" : null],
    [studioT("studio.profile.currentStreak"), ready ? formatNullableDays(stats?.currentStreakDays) : unavailable ? "—" : null],
    [studioT("studio.profile.longestStreak"), ready ? formatNullableDays(stats?.longestStreakDays) : unavailable ? "—" : null],
  ]
  const pending = values.some(([, value]) => value === null)
  // One shape, rendered by either the speaking wrapper or a plain div. Keeping
  // the class list in one place is what stops the two arms from drifting into
  // two different strips.
  const stripClassName =
    "grid grid-cols-2 divide-x divide-y divide-[var(--cv-border-subtle)] overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] sm:grid-cols-3 lg:grid-cols-5 lg:divide-y-0"

  // Every unread figure used to be its OWN live region: five `role="status"`
  // spans in one strip, so a screen reader announced "still counting lifetime
  // tokens", "still counting peak day", ... five times for one load. That is
  // the per-bone noise the skeleton ARIA rule exists to prevent.
  //
  // Collapsing it is NOT the same as deleting it. Bones are `aria-hidden`, so a
  // strip that carried `aria-busy` and nothing else went from announcing five
  // times to announcing ZERO times — a silent wait is a worse regression than a
  // noisy one. `SkeletonRegion` is the one element allowed to speak: it brings
  // `role="status"`, `aria-live="polite"`, `aria-busy` and exactly one
  // visually-hidden label. The label reuses the same key the five per-cell
  // labels used, with the strip's subject in place of a per-cell one — and it
  // is now localized on BOTH halves, where the old per-cell label interpolated
  // a raw English column name into a translated sentence.
  //
  // The sr-only label is absolutely positioned, so it takes no grid cell.
  if (!pending) {
    return (
      <div className={stripClassName} data-testid="codevalanche-profile-stat-strip">
        <CodevalancheProfileDonorStatCells values={values} />
      </div>
    )
  }
  return (
    <LoadingState label={settingsT("settings.profile.stillCountingTolowercase", {
        toLowerCase: settingsT("settings.profile.activity").toLowerCase(),
      })}><SkeletonRegion
      label={settingsT("settings.profile.stillCountingTolowercase", {
        toLowerCase: settingsT("settings.profile.activity").toLowerCase(),
      })}
      className={stripClassName}
      data-testid="codevalanche-profile-stat-strip"
    >
      <CodevalancheProfileDonorStatCells values={values} />
    </SkeletonRegion></LoadingState>
  )
}

function formatNullableCompact(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? formatCompactCount(value) : "—"
}

function formatNullableNumber(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value)).toLocaleString(readCodevalancheStudioFormattingLocale())
    : "—"
}

function formatNullableDays(value: number | null | undefined): string {
  return formatCodevalancheProfileShareDays(value ?? null)
}

function CodevalancheProfileInsightsSection(input: {
  insights?: CodevalancheProfileInsights
  providers: CodevalancheProfileProviderModel
  timestampFormat: CodevalancheTimestampFormat
}) {
  const insights = input.insights
  const providerRow = input.providers.state === "ready" && insights?.topProvider
    ? input.providers.rows.find((row) => row.rawDriverId === insights.topProvider?.driverId)
    : null
  const providerLabel = providerRow?.label ?? insights?.topProvider?.driverId ?? "—"
  const cards = [
    [settingsT("settings.profile.mostUsedProvider"), insights?.topProvider
      ? `${providerLabel} · ${formatProfilePercent(insights.topProvider.percentOfTokens)}%`
      : "—"],
    [studioT("studio.profile.mostUsedReasoning"), insights?.topReasoning
      ? `${capitalizeProfileLabel(insights.topReasoning.effort)} · ${formatProfilePercent(insights.topReasoning.percent)}%`
      : "—"],
    [studioT("studio.profile.mostActiveHour"), formatProfileHour(insights?.mostActiveHour, input.timestampFormat)],
    [studioT("studio.profile.mostWorkedProject"), formatMostWorkedProject(insights?.mostWorkedProject)],
    [studioT("studio.profile.totalThreads"), formatNullableNumber(insights?.totalThreads)],
  ] as const
  return (
    <section className="flex flex-col gap-3" data-testid="codevalanche-profile-insights">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.profile.activityInsights")}</h3>
      <dl className="flex flex-col gap-2">
        {cards.map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-3">
            <dt className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{label}</dt>
            <dd className="truncate text-platform-caption font-normal tabular-nums text-[var(--cv-fg)]" title={value}>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function formatProfilePercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function formatProfileHour(value: number | null | undefined, timestampFormat: CodevalancheTimestampFormat): string {
  return formatCodevalancheSettingsHourBucket(value, timestampFormat) || "—"
}

function formatMostWorkedProject(value: CodevalancheProfileInsights["mostWorkedProject"] | undefined): string {
  if (!value) return "—"
  return `${value.title} · ${studioT("studio.count.prompts", { count: value.promptCount })}`
}

function capitalizeProfileLabel(value: string): string {
  return value.length > 0 ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value
}

function CodevalancheProfileModelsSection(input: { onRetry: () => void; models?: readonly CodevalancheProfileModelUsage[] }) {
  const models = input.models ?? []
  return (
    <section className="flex flex-col gap-3" data-testid="codevalanche-profile-models">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.profile.modelUsage")}</h3>
      {models.length === 0 ? (
        <EmptyState message={settingsT("settings.profile.noModelActivityYet")} actionLabel={settingsT("common.refresh")} onAction={input.onRetry} />
      ) : (
        <ul className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
          {models.map((model) => (
            <li key={`${model.driverId}:${model.modelId}`} className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3 text-platform-caption">
                <ProviderOptionLabel provider={describeCodevalancheProfileProvider(model.driverId).driverId} label={codevalancheProfileModelLabel(model)} className="min-w-0 truncate text-platform-caption font-normal" />
                <span className="shrink-0 tabular-nums text-[var(--cv-fg-muted)]">{isCodevalancheProfileModelUncounted(model) ? "—" : `${formatProfilePercent(model.percentOfTokens)}%`}</span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)]">
                {isCodevalancheProfileModelUncounted(model) || model.percentOfTokens <= 0 ? null : <div className="h-full rounded-[var(--cv-radius-pill)] bg-[var(--cv-accent)]" style={{ width: `${Math.min(100, Math.max(2, model.percentOfTokens))}%` }} />}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
