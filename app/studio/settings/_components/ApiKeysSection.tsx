"use client"

import { StatusPill } from "@/components/ui/status"
import { useCallback, useEffect, useState } from "react"
import { KeyRound, Trash2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { CodevalancheProviderRowsSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import {
  CODEVALANCHE_DESKTOP_SECRET_PROVIDERS,
  deleteCodevalancheDesktopSecretFromGlobal,
  isCodevalancheDesktopSecureSecretsAvailable,
  listCodevalancheDesktopSecretRefsFromGlobal,
  setCodevalancheDesktopSecretFromGlobal,
  type CodevalancheDesktopSecretProviderId,
  type CodevalancheDesktopSecretProviderInfo,
  type CodevalancheDesktopSecretRef,
} from "@/lib/desktop/codevalancheDesktopSecretsClient"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import {
  createCodevalancheSettingsMessage as settingsMessage,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"

export type CodevalancheDesktopApiKeysStatus = "loading" | "ready" | "failed" | "unsupported" | "encryption_unavailable"

export type CodevalancheDesktopApiKeyChange = {
  providerId: CodevalancheDesktopSecretProviderId
  configured: boolean
}

type ApiKeyRowBusy = "saving" | "removing" | null

// Week 4 trust surface: cloud API keys over the write-only secrets bridge.
// Key values live exclusively in the controlled inputs below — never in any
// store, query cache, or URL — and are cleared the moment a save succeeds.
// There is no read path: a configured key renders as a static mask.
export function useCodevalancheDesktopApiKeys() {
  const [status, setStatus] = useState<CodevalancheDesktopApiKeysStatus>("loading")
  const [refs, setRefs] = useState<CodevalancheDesktopSecretRef[]>([])

  useEffect(() => {
    let cancelled = false
    if (!isCodevalancheDesktopSecureSecretsAvailable()) {
      setStatus("unsupported")
      return
    }
    void listCodevalancheDesktopSecretRefsFromGlobal().then((result) => {
      if (cancelled) return
      if (!result.ok && result.error === "encryption_unavailable") {
        setStatus("encryption_unavailable")
        return
      }
      // A list that could not be read is not an empty list: the keys may well be there.
      if (!result.ok) {
        setStatus("failed")
        return
      }
      setRefs(result.secrets)
      setStatus("ready")
    })
    return () => {
      cancelled = true
    }
  }, [])

  const refresh = useCallback(async () => {
    const result = await listCodevalancheDesktopSecretRefsFromGlobal()
    if (!result.ok) return
    setRefs(result.secrets)
    setStatus("ready")
  }, [])

  const markEncryptionUnavailable = useCallback(() => {
    setStatus("encryption_unavailable")
  }, [])

  return { status, refs, refresh, markEncryptionUnavailable }
}

export function findCodevalancheDesktopApiKeyRef(
  refs: readonly CodevalancheDesktopSecretRef[],
  providerId: string,
): CodevalancheDesktopSecretRef | null {
  return refs.find((item) => item.providerId === providerId) || null
}

export function ApiKeyRow(input: {
  provider: CodevalancheDesktopSecretProviderInfo
  configuredRef: CodevalancheDesktopSecretRef | null
  onChanged: (change: CodevalancheDesktopApiKeyChange) => Promise<void>
  onEncryptionUnavailable?: () => void
  embedded?: boolean
}) {
  const { provider, configuredRef } = input
  const [draft, setDraft] = useState("")
  const [busy, setBusy] = useState<ApiKeyRowBusy>(null)
  const [rowError, setRowError] = useState<CodevalancheSettingsMessage | null>(null)
  const [notice, setNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)

  const hintMismatch = Boolean(
    draft.trim() &&
    provider.keyHintPrefix &&
    !draft.trim().startsWith(provider.keyHintPrefix),
  )

  async function handleSave() {
    const value = draft.trim()
    setNotice(null)
    setRowError(null)
    if (!value) {
      setRowError(settingsMessage("settings.common.pasteAKeyBeforeSaving"))
      return
    }
    setBusy("saving")
    const result = await setCodevalancheDesktopSecretFromGlobal(provider.providerId, value)
    if (!result.ok) {
      setBusy(null)
      if (result.error === "encryption_unavailable") {
        input.onEncryptionUnavailable?.()
        return
      }
      setRowError(formatApiKeySaveError(result.error))
      return
    }
    // Clear the plaintext from local state immediately on success.
    setDraft("")
    try {
      await input.onChanged({ providerId: provider.providerId, configured: true })
    } catch {
      setBusy(null)
      setRowError(settingsMessage(result.runtimeState === "restart_required"
        ? "settings.providers.theKeyWasSavedButCodevalancheCouldNot"
        : "settings.providers.theKeyWasSavedSecurelyButProviderSettings"))
      return
    }
    setBusy(null)
    if (result.runtimeState === "restart_required") {
      setRowError(settingsMessage("settings.providers.theKeyWasEncryptedAndSavedButCodevalanche"))
      return
    }
    setNotice(settingsMessage("settings.providers.keySavedEncrypted"))
  }

  async function handleRemove() {
    setNotice(null)
    setRowError(null)
    setBusy("removing")
    const result = await deleteCodevalancheDesktopSecretFromGlobal(provider.providerId)
    if (!result.ok) {
      setBusy(null)
      // Keep the confirm dialog open so the failure has a recovery path.
      setRowError(settingsMessage("settings.providers.keyRemoveFailed"))
      return
    }
    setConfirmRemove(false)
    try {
      await input.onChanged({ providerId: provider.providerId, configured: false })
    } catch {
      setBusy(null)
      setRowError(settingsMessage(result.runtimeState === "restart_required"
        ? "settings.providers.theStoredKeyWasRemovedButCodevalancheCould"
        : "settings.providers.theKeyWasRemovedSecurelyButProviderSettings"))
      return
    }
    setBusy(null)
    if (result.runtimeState === "restart_required") {
      setRowError(settingsMessage("settings.providers.theStoredKeyWasRemovedButCodevalancheCould"))
      return
    }
    setNotice(settingsMessage("settings.providers.keyRemoved"))
  }

  return (
    <div
      className="grid gap-2 rounded-cv-panel bg-[color-mix(in_srgb,var(--cv-surface-raised)_70%,var(--cv-surface))] px-4 py-3"
      data-testid={`settings-api-key-row-${provider.providerId}`}
    >
      {!input.embedded ? <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-platform-caption font-semibold text-[var(--cv-fg)]">
          {settingsT("settings.providers.apiKeyHeading", { provider: provider.label })}
        </span>
        <StatusPill className="font-mono font-normal">
          {provider.envVar}
        </StatusPill>
        {configuredRef ? (
          <StatusPill
            tone="success"
            dot
            data-testid={`settings-api-key-configured-${provider.providerId}`}
          >
            {configuredRef.backend === "encrypted_local" ? settingsT("settings.providers.encryptedOnThisDevice") : settingsT("settings.providers.configured")}
          </StatusPill>
        ) : (
          <StatusPill>
            {settingsT("settings.providers.notConfigured")}</StatusPill>
        )}
      </div> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {configuredRef ? (
          <span className="select-none font-mono text-platform-caption tracking-widest text-[var(--cv-fg-muted)]" aria-label={settingsT("settings.providers.savedKeyIsHidden")}>
            ••••••••••••
          </span>
        ) : null}
        <Input
          type="password"
          aria-label={settingsT("settings.providers.pasteProviderApiKey", { provider: provider.label })}
          autoComplete="off"
          spellCheck={false}
          value={draft}
          placeholder={configuredRef
            ? settingsT("settings.providers.pasteANewKeyToReplace")
            : settingsT("settings.providers.pasteProviderApiKey", { provider: provider.label })}
          className="h-8 min-w-0 flex-1 font-mono text-platform-caption"
          data-testid={`settings-api-key-input-${provider.providerId}`}
          disabled={busy !== null}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="button"
          size="sm"
          className="rounded-cv-control"
          disabled={busy !== null || !draft.trim()}
          data-testid={`settings-api-key-save-${provider.providerId}`}
          onClick={() => void handleSave()}
        >
          {busy === "saving" ? settingsT("settings.providers.saving") : configuredRef ? settingsT("settings.providers.replace") : settingsT("common.save")}
        </Button>
        {configuredRef ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="rounded-cv-control"
            disabled={busy !== null}
            title={settingsT("settings.providers.removeTheEncryptedProviderKeyFromThisDevice", { provider: provider.label })}
            data-testid={`settings-api-key-remove-${provider.providerId}`}
            onClick={() => setConfirmRemove(true)}
          >
            <Trash2 className="size-[var(--cv-icon)]" />
            {settingsT("common.remove")}</Button>
        ) : null}
      </div>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.providers.savingOrRemovingAKeyReloadsCodevalancheS")}</p>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={(open) => {
          if (!open && busy === null) setConfirmRemove(false)
        }}
        title={settingsT("settings.providers.confirmRemoveKeyTitle")}
        objectName={`${provider.label} (${provider.envVar})`}
        description={settingsT("settings.providers.theEncryptedProviderKeyWillBeRemovedAnd", { provider: provider.label })}
        confirmLabel={settingsT("common.remove")}
        pendingLabel={settingsT("settings.common.removing")}
        isPending={busy === "removing"}
        error={confirmRemove && rowError ? translateCodevalancheSettingsMessage(rowError) : null}
        onConfirm={() => void handleRemove()}
        testId={`settings-api-key-remove-confirm-${provider.providerId}`}
      />
      {hintMismatch ? (
        <p className="text-platform-caption text-[var(--cv-warning)]">
          {settingsT("settings.providers.keyHintMismatch", { provider: provider.label, prefix: provider.keyHintPrefix ?? "" })}</p>
      ) : null}
      {notice ? (
        <p className="text-platform-caption text-[var(--cv-success)]" role="status">
          {translateCodevalancheSettingsMessage(notice)}
        </p>
      ) : null}
      {rowError ? (
        <p className="text-platform-caption text-[var(--cv-danger)]" role="alert">
          {translateCodevalancheSettingsMessage(rowError)}
        </p>
      ) : null}
    </div>
  )
}

export function ApiKeysStatusNotice(input: { status: CodevalancheDesktopApiKeysStatus }) {
  if (input.status === "unsupported") {
    return (
      <p className="rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="settings-api-keys-unsupported">
        {settingsT("settings.providers.apiKeysAreStoredOnlyInTheDesktop")}</p>
    )
  }
  if (input.status === "encryption_unavailable") {
    return (
      <p className="rounded-cv-panel border border-[color-mix(in_srgb,var(--cv-danger)_34%,var(--cv-border-subtle))] bg-[var(--cv-danger-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-danger)]" data-testid="settings-api-keys-encryption-unavailable">
        {settingsT("settings.providers.yourOsSecureStorageIsnTAvailableSo")}</p>
    )
  }
  return null
}

export function ApiKeysSection() {
  const { status, refs, refresh, markEncryptionUnavailable } = useCodevalancheDesktopApiKeys()

  return (
    <div className={SETTINGS_GROUP_CLASS} data-testid="settings-api-keys">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
        <span className="flex items-center gap-2">
          <KeyRound className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
          {settingsT("settings.providers.apiKeys")}</span></h3>

      <ApiKeysStatusNotice status={status} />

      {status === "loading" ? (
        // Was a column of bare `h-12 animate-pulse` boxes with `aria-hidden` on
        // the whole group — visually a ghost, but SILENT: a screen-reader user
        // was told nothing at all while provider keys loaded. The provider-row
        // skeleton keeps one bone row per provider (so the list does not grow
        // under the pointer) and announces the wait exactly once.
        <CodevalancheProviderRowsSkeleton
          label={settingsT("settings.providers.loadingProviderSettings")}
          rows={CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.length}
        />
      ) : null}

      {status === "ready" ? (
        <div className="grid gap-3">
          {CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.map((provider) => (
            <ApiKeyRow
              key={provider.providerId}
              provider={provider}
              configuredRef={findCodevalancheDesktopApiKeyRef(refs, provider.providerId)}
              onChanged={() => refresh()}
              onEncryptionUnavailable={markEncryptionUnavailable}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function formatApiKeySaveError(error: string | undefined): CodevalancheSettingsMessage {
  if (error === "empty_secret") return settingsMessage("settings.common.pasteAKeyBeforeSaving")
  if (error === "unknown_provider") return settingsMessage("settings.providers.thisProviderDoesNotAcceptPastedKeys")
  if (error === "unauthorized_sender") return settingsMessage("settings.providers.keySaveWasBlockedTheRequestDidNot")
  return settingsMessage("settings.providers.couldNotSaveTheKeyTryAgain")
}
