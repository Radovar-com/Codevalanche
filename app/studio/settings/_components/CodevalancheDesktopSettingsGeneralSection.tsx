"use client"

import { CodevalancheTerminalCommandRow } from "./CodevalancheTerminalCommandRow"
import { CodevalancheTranscriptDensityRow } from "./CodevalancheTranscriptDensityRow"
import { Input } from "@/components/ui/input"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from "react"
import { ImagePlus, Trash2, CircleUser as UserCircle } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { CodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession"
import { requestCodevalancheAccountEntry } from "@/lib/codevalanche/session/codevalancheAccountEntryClient"
import { CodevalancheAccountWorkNotice } from "@/app/studio/_components/CodevalancheAccountWorkNotice"
import type { CodevalancheDesktopSettingsPanelModel } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import {
  resolveCodevalancheDesktopAccountProfile,
  updateCodevalancheDesktopAccountProfile,
  type CodevalancheDesktopComposerSettings,
  type CodevalancheDesktopProfileSettings,
  type CodevalancheNotificationSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheDesktopLocalizationSettings } from "@/lib/desktop/localization/index.ts"
import { scheduleBrowserTask } from "@/lib/ui/browserTaskScheduler"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import {
  CodevalancheDesktopSettingsEmptyState,
  CodevalancheDesktopSettingsStatusBanner,
} from "./CodevalancheDesktopSettingsAtoms"
import { CodevalancheDesktopSettingsNotificationsSection } from "./CodevalancheDesktopSettingsSections"
import { CodevalancheDesktopSettingsComposerSection } from "./CodevalancheDesktopSettingsComposerSection"
import { CodevalancheDesktopSettingsLanguageSection } from "./CodevalancheDesktopSettingsLanguageSection"
import {
  buildCodevalancheDesktopAvatarInitials,
  buildCodevalancheDesktopProfileDraft,
  normalizeCodevalancheDesktopProfileDraft,
  serializeCodevalancheDesktopProfileDraft,
} from "./codevalancheDesktopProfileDraftModel"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import { localizeCodevalancheDesktopSettingsFailure, readCodevalancheFailureTechnicalText } from "./codevalancheDesktopSettingsFailure.ts"

export function CodevalancheDesktopSettingsGeneralSection(input: {
  titleInTab?: boolean
  model: CodevalancheDesktopSettingsPanelModel | null
  isLoading: boolean
  isSaving: boolean
  error: string | null
  /** #190: the app's own text for `error`, folded under Details. */
  errorDetail?: string | null
  session: CodevalancheSession | null
  isSessionLoading: boolean
  onLogout: () => void
  notifications: CodevalancheNotificationSettings | null
  canSaveNotifications: boolean
  onRetrySettings: () => void
  onNotificationsChange: (next: CodevalancheNotificationSettings) => void
  composer: CodevalancheDesktopComposerSettings | null
  onComposerChange: (next: CodevalancheDesktopComposerSettings) => void
  localization: CodevalancheDesktopLocalizationSettings | null
  onLocalizationChange: (next: CodevalancheDesktopLocalizationSettings) => void
  profile: CodevalancheDesktopProfileSettings | null
  canSaveProfile: boolean
  onProfileChange: (next: CodevalancheDesktopProfileSettings) => void
  /** The phone companion preview flag; false hides the phone-notifications switch. */
  phoneCompanionEnabled?: boolean
}) {
  const settingsError = localizeCodevalancheDesktopSettingsFailure(input.error)
  const realAccountSession = isCodevalancheRealAccountSession(input.session)
  const profileSession = realAccountSession ? input.session : null
  const profileSubjectKey = JSON.stringify(profileSession ? [profileSession.tenantId, profileSession.userId] : null)
  const profileBaseline = useMemo(
    () => buildCodevalancheDesktopProfileDraft(input.profile, profileSession, input.isSessionLoading),
    [input.profile, profileSession, input.isSessionLoading],
  )
  const profileBaselineKey = serializeCodevalancheDesktopProfileDraft(profileBaseline, profileSession)
  const [profileDraftState, setProfileDraftState] = useState(() => ({ subjectKey: profileSubjectKey, value: profileBaseline }))
  // A different subject uses its own baseline even before the synchronization
  // effect runs, so no render can schedule the previous subject's autosave.
  const profileDraft = profileDraftState.subjectKey === profileSubjectKey ? profileDraftState.value : profileBaseline
  const [avatarUploadError, setAvatarUploadError] = useState<CodevalancheSettingsMessage | null>(null)
  const [accountEntryError, setAccountEntryError] = useState<CodevalancheSettingsMessage | null>(null)
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null)
  const lastSyncedProfileKeyRef = useRef(profileBaselineKey)
  const normalizedProfileDraft = useMemo(() => {
    const typed = normalizeCodevalancheDesktopProfileDraft(profileDraft, profileSession)
    // An emptied (or blank) name is not a name to save: the stored profile reads
    // an empty name back as "Guest" or the session's name, so the field could
    // never match it and every finished save scheduled the next one. The saved
    // name stands until a real one is typed; other profile edits still save.
    const normalized = typed.fullName.trim() ? typed : { ...typed, fullName: profileBaseline.fullName }
    return normalizeCodevalancheDesktopProfileDraft({
      ...normalized,
      avatarInitials: buildCodevalancheDesktopAvatarInitials(normalized.fullName || input.session?.email || "U"),
    }, profileSession)
  }, [profileDraft, profileSession, input.session?.email, profileBaseline.fullName])
  const avatarInitials = normalizedProfileDraft.avatarInitials
  const normalizedProfileDraftKey = serializeCodevalancheDesktopProfileDraft(normalizedProfileDraft, profileSession)
  const profileChanged = normalizedProfileDraftKey !== profileBaselineKey
  const canAutoSaveProfile = input.canSaveProfile && profileChanged && !input.isSaving
  const avatarImageDataUrl = normalizedProfileDraft.avatarImageDataUrl
  const onProfileChange = input.onProfileChange
  const unsaved = input.canSaveProfile && profileChanged
  const profileAutosaveRef = useRef({ profile: input.profile, session: profileSession, draft: normalizedProfileDraft, subjectKey: profileSubjectKey, unsaved, onProfileChange })
  useLayoutEffect(() => {
    profileAutosaveRef.current = { profile: input.profile, session: profileSession, draft: normalizedProfileDraft, subjectKey: profileSubjectKey, unsaved, onProfileChange }
  }, [input.profile, profileSession, normalizedProfileDraft, profileSubjectKey, unsaved, onProfileChange])

  useEffect(() => {
    setProfileDraftState((current) => {
      const previousSyncedProfileKey = lastSyncedProfileKeyRef.current
      lastSyncedProfileKeyRef.current = profileBaselineKey
      if (current.subjectKey !== profileSubjectKey) return { subjectKey: profileSubjectKey, value: profileBaseline }
      const currentKey = serializeCodevalancheDesktopProfileDraft(
        normalizeCodevalancheDesktopProfileDraft(current.value, profileSession),
        profileSession,
      )
      if (currentKey !== previousSyncedProfileKey && currentKey !== profileBaselineKey) {
        return current
      }
      return current.value === profileBaseline ? current : { subjectKey: profileSubjectKey, value: profileBaseline }
    })
  }, [profileBaseline, profileBaselineKey, profileSession, profileSubjectKey])

  useEffect(() => {
    if (!canAutoSaveProfile) return
    return scheduleBrowserTask(() => {
      if (profileAutosaveRef.current.subjectKey === profileSubjectKey) saveProfileDraft(profileAutosaveRef.current)
    }, 650)
  }, [
    canAutoSaveProfile,
    onProfileChange,
    normalizedProfileDraftKey,
    profileSubjectKey,
  ])
  // Closing Settings before the autosave delay keeps the last change.
  useEffect(() => () => {
    if (profileAutosaveRef.current.unsaved) saveProfileDraft(profileAutosaveRef.current)
  }, [])

  function saveProfileDraft({ profile, session, draft, onProfileChange: save }: typeof profileAutosaveRef.current) {
    if (!session) {
      save(draft)
      return
    }
    save(updateCodevalancheDesktopAccountProfile(profile, session, {
      ...resolveCodevalancheDesktopAccountProfile(profile, session),
      displayName: draft.fullName,
      avatarInitials: draft.avatarInitials,
      avatarImageDataUrl: draft.avatarImageDataUrl,
      avatarUsesInitials: draft.avatarImageDataUrl === "",
    }))
  }

  function patchProfileDraft(patch: Partial<CodevalancheDesktopProfileSettings>) {
    setProfileDraftState((current) => current.subjectKey !== profileSubjectKey ? current : ({
      subjectKey: profileSubjectKey,
      value: { ...current.value, ...patch },
    }))
  }

  function handleAvatarPhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      setAvatarUploadError(createCodevalancheSettingsMessage("settings.surface.chooseAPngJpgWebpOrGifImage"))
      return
    }
    if (file.size > 750_000) {
      setAvatarUploadError(createCodevalancheSettingsMessage("settings.surface.chooseAnImageUnder750Kb"))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== "string") return
      setAvatarUploadError(null)
      patchProfileDraft({
        avatarImageDataUrl: reader.result,
        avatarInitials,
      })
    }
    reader.onerror = () => {
      setAvatarUploadError(createCodevalancheSettingsMessage("settings.surface.couldNotReadThatImage"))
    }
    reader.readAsDataURL(file)
  }

  function removeAvatarPhoto() {
    setAvatarUploadError(null)
    patchProfileDraft({
      avatarImageDataUrl: "",
      avatarInitials,
    })
  }

  async function openAccountEntry(mode: "signin" | "signup") {
    setAccountEntryError(null)
    const result = await requestCodevalancheAccountEntry(mode)
    if (!result.ok) setAccountEntryError(createCodevalancheSettingsMessage("settings.surface.codevalancheAccountServiceIsUnavailableRightNowGuest"))
  }

  return (
    <div className={SETTINGS_PAGE_CLASS}>
      <h2 className={input.titleInTab ? "sr-only" : SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.common.general")}</h2>

      <section className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.general.account.title")}</h3>
        <div className={SETTINGS_CARD_CLASS}>
          {/* Audit 23 Nov 2026: at 800 x 600 the Guest mode sentence was cut beside
              the buttons. It wraps, and the buttons move under it when room runs out. */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--cv-border-subtle)] px-4 py-3" data-testid="settings-account-row">
            <div className="min-w-0 flex-[1_1_calc(var(--cv-u)*224)]">
              <div className={SETTINGS_ROW_LABEL_CLASS}>
                {realAccountSession ? settingsT("settings.surface.email") : settingsT("settings.surface.guestMode")}
              </div>
              <div className={cn(SETTINGS_ROW_DESCRIPTION_CLASS, realAccountSession ? "truncate" : null)}>
                {realAccountSession ? input.session?.email : settingsT("settings.surface.localWorkspaceAccessWithoutACodevalancheAccount")}
              </div>
              {!realAccountSession ? <CodevalancheAccountWorkNotice /> : null}
            </div>
            {realAccountSession ? (
              <Button
                type="button"
                variant="secondary"
                onClick={input.onLogout}
                className="h-[var(--cv-control-md)] shrink-0 rounded-[var(--cv-radius-control)] px-4 text-platform-caption font-semibold"
              >
                {settingsT("settings.surface.signOut")}</Button>
            ) : (
              <div className="flex shrink-0 gap-2">
                <Button type="button" variant="secondary" onClick={() => void openAccountEntry("signin")}>{settingsT("common.signIn")}</Button>
                <Button type="button" onClick={() => void openAccountEntry("signup")}>{settingsT("settings.surface.createAccount")}</Button>
              </div>
            )}
          </div>
          {accountEntryError ? <p className="border-b border-[var(--cv-border-subtle)] px-4 py-2 text-platform-caption text-[var(--cv-warning)]" role="status">{translateCodevalancheSettingsMessage(accountEntryError)}</p> : null}
          <div className="divide-y divide-[var(--cv-border-subtle)] px-4">
            <div className="grid gap-3 py-3 sm:grid-cols-[var(--cv-grid-settings-general-section-grid-cols)] sm:items-center">
              <label htmlFor="codevalanche-profile-avatar" className={SETTINGS_ROW_LABEL_CLASS}>
                {settingsT("settings.surface.avatar")}</label>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Input variant="bare"
                  ref={avatarFileInputRef}
                  id="codevalanche-profile-avatar"
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="sr-only"
                  onChange={handleAvatarPhotoChange}
                />
                <Button variant="native" size="unstyled"
                  type="button"
                  aria-label={settingsT("settings.common.uploadAvatarPhoto")}
                  title={settingsT("settings.common.uploadAvatarPhoto")}
                  onClick={() => avatarFileInputRef.current?.click()}
                  className={cn(
                    "group relative grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)] text-platform-body font-semibold text-[var(--cv-fg)] ring-1 ring-[var(--cv-border-subtle)] ui-hover-surface",
                    PLATFORM_FOCUS_RING_INSET_CLASS,
                  )}
                >
                  {avatarImageDataUrl ? (
                    <img
                      alt=""
                      src={avatarImageDataUrl}
                      className="h-full w-full object-cover"
                    />
                  ) : avatarInitials ? (
                    avatarInitials
                  ) : (
                    <UserCircle className="h-6 w-6 text-[var(--cv-fg-muted)]" />
                  )}
                  <span className="absolute inset-0 grid place-items-center bg-[color-mix(in_srgb,var(--cv-bg)_68%,transparent)] text-[var(--cv-fg)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                    <ImagePlus className="size-[var(--cv-icon)]" />
                  </span>
                </Button>
                {avatarImageDataUrl ? (
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={settingsT("settings.common.removeAvatarPhoto")}
                    title={settingsT("settings.common.removeAvatarPhoto")}
                    onClick={removeAvatarPhoto}
                    className="grid h-8 w-8 place-items-center rounded-[var(--cv-radius-control)] p-0 text-[var(--cv-fg-muted)] ui-hover-surface"
                  >
                    <Trash2 className="size-[var(--cv-icon)]" />
                  </Button>
                ) : null}
                {avatarUploadError ? (
                  <span className="basis-full text-right text-platform-caption text-[var(--cv-danger)]" role="alert">
                    {translateCodevalancheSettingsMessage(avatarUploadError)}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="grid gap-3 py-3 sm:grid-cols-[var(--cv-grid-settings-general-section-grid-cols)] sm:items-center">
              <label htmlFor="codevalanche-profile-full-name" className={SETTINGS_ROW_LABEL_CLASS}>
                {settingsT("settings.surface.fullName")}</label>
              <Input
                variant="strong"
                id="codevalanche-profile-full-name"
                value={profileDraft.fullName}
                onChange={(event) => patchProfileDraft({ fullName: event.target.value })}
                onBlur={() => { if (!profileDraft.fullName.trim()) patchProfileDraft({ fullName: profileBaseline.fullName }) }}
                className="h-10 text-platform-caption font-medium"
                placeholder={input.session?.displayName || settingsT("settings.surface.fullName")}
              />
            </div>
          </div>
        </div>
      </section>

      <CodevalancheTerminalCommandRow />

      <CodevalancheTranscriptDensityRow />

      <CodevalancheDesktopSettingsStatusBanner
        error={settingsError}
        errorDetail={readCodevalancheFailureTechnicalText(input.errorDetail)}
        isLoading={input.isLoading}
      />
      {!input.model && !input.isLoading ? <CodevalancheDesktopSettingsEmptyState /> : null}
      {input.localization ? (
        <CodevalancheDesktopSettingsLanguageSection
          settings={input.localization}
          isSaving={input.isSaving}
          canSave={input.canSaveNotifications}
          disabledReason={input.canSaveNotifications ? null : settingsError}
          onRetry={input.onRetrySettings}
          onChange={input.onLocalizationChange}
        />
      ) : null}
      {input.composer ? (
        <CodevalancheDesktopSettingsComposerSection
          settings={input.composer}
          isSaving={input.isSaving}
          canSave={input.canSaveNotifications}
          disabledReason={input.canSaveNotifications
            ? null
            : settingsError || settingsT("settings.navigation.secureSettingsStorageUnavailable")}
          onRetry={input.onRetrySettings}
          onChange={input.onComposerChange}
        />
      ) : null}
      {input.notifications ? (
        <CodevalancheDesktopSettingsNotificationsSection
          settings={input.notifications}
          isSaving={input.isSaving}
          canSave={input.canSaveNotifications}
          disabledReason={input.canSaveNotifications
            ? null
            : settingsError || settingsT("settings.navigation.secureSettingsStorageUnavailable")}
          onRetry={input.onRetrySettings}
          onChange={input.onNotificationsChange}
          phoneCompanionEnabled={input.phoneCompanionEnabled}
        />
      ) : null}
    </div>
  )
}
