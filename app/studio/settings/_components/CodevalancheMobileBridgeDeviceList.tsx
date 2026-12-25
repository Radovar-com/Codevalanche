"use client"

import { codevalancheSettingsInlineEscape } from "@/app/studio/settings/_components/codevalancheSettingsInlineEscape"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { AndroidBrand, AppleBrand, Globe, Monitor, Smartphone } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { StatusPill } from "@/components/ui/status"
import {
  formatCodevalancheMobileDeviceLastSeen,
  isCodevalancheMobileDeviceAwaitingApproval,
  normalizeCodevalancheMobileDeviceRename,
  resolveCodevalancheMobileDevicePlatform,
  type CodevalancheMobileBridgeDevice as BridgeDevice,
} from "@/lib/desktop/codevalancheDesktopMobileBridge"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

/**
 * Devices screen (17 Dec 2026): one row per device that can control this PC —
 * a paired phone or a paired browser — with its presence, when it was last
 * heard from, a name the owner can change at any time, and a revoke.
 *
 * "Revoke all others" removes every listed device: the list never contains
 * this PC itself, so every row is an "other". A "This device" badge is NOT
 * drawn: Settings runs inside the desktop shell, where no listed device is the
 * one the owner is using, and the host has nothing that could say otherwise.
 *
 * A PC waiting for approval (several PCs, 18 Dec 2026) shows "Waiting for
 * approval", the 4-digit number the other PC shows too, and Allow / Refuse
 * (Refuse removes it, exactly as a revoke). It cannot be renamed until allowed.
 *
 * Controls the owner cannot use right now are hidden, never disabled.
 */
export function CodevalancheMobileBridgeDeviceList(input: {
  devices: readonly BridgeDevice[]
  isOnline: (device: BridgeDevice) => boolean
  formatLastSeen: (timestamp: number) => string
  busy: boolean
  /** Saves the name; resolves to an error sentence, or null when it was saved. */
  onRename: ((deviceId: string, name: string) => Promise<string | null>) | null
  onRevoke: (deviceId: string) => void
  onRevokeAll: (() => void) | null
  /** "Allow" on a waiting PC; null on a shell that has no PCs (Allow hidden). */
  onApprove?: ((deviceId: string) => void) | null
  /** Spacing above the list; the mounted card puts it under the pairing area. */
  className?: string
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [renameError, setRenameError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  if (input.devices.length === 0) return null

  function startRename(device: BridgeDevice) {
    setEditing(device.deviceId)
    setDraft(device.name)
    setRenameError(null)
  }

  async function saveRename(deviceId: string) {
    if (!input.onRename || saving) return
    const name = normalizeCodevalancheMobileDeviceRename(draft)
    if (name === null) {
      setRenameError(settingsT("settings.connections.error.deviceNameInvalid"))
      return
    }
    setSaving(true)
    try {
      const error = await input.onRename(deviceId, name)
      if (error === null) {
        setEditing(null)
        setRenameError(null)
      } else {
        setRenameError(error)
      }
    } finally {
      setSaving(false)
    }
  }

  const actionsHidden = input.busy || saving
  return (
    <div className={input.className ?? "mt-4"} data-testid="codevalanche-mobile-bridge-devices">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <div className="text-platform-caption font-semibold text-[var(--cv-fg-secondary)]">
          {settingsT("settings.connections.pairedDevices")}
        </div>
        {input.onRevokeAll && input.devices.length > 1 && !actionsHidden && editing === null ? (
          <Button type="button" variant="outline" size="sm" onClick={input.onRevokeAll}>
            {settingsT("settings.connections.revokeAllOthers")}
          </Button>
        ) : null}
      </div>
      {input.devices.map((device) => {
        const online = input.isOnline(device)
        const renaming = editing === device.deviceId
        const waiting = isCodevalancheMobileDeviceAwaitingApproval(device)
        return (
          <div
            key={device.deviceId}
            data-testid="codevalanche-mobile-bridge-device-row"
            data-approval={waiting ? "pending" : undefined}
            className="border-b border-[var(--cv-border-subtle)] py-3 last:border-0 last:pb-0"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 basis-48 items-start gap-2">
                <DeviceGlyph device={device} renaming={renaming} />
                <div className="min-w-0 flex-1">
                  {renaming ? (
                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(event) => { event.preventDefault(); void saveRename(device.deviceId) }}
                    >
                      <Input
                        autoFocus
                        value={draft}
                        maxLength={64}
                        aria-label={settingsT("settings.connections.deviceNameLabel")}
                        aria-invalid={renameError ? true : undefined}
                        onChange={(event) => { setDraft(event.target.value); setRenameError(null) }}
                        {...codevalancheSettingsInlineEscape()}
                        onKeyDown={(event) => { if (event.key === "Escape") setEditing(null) }}
                        className="min-w-0 flex-1 basis-40"
                      />
                      {saving ? null : (
                        <>
                          <Button type="submit" size="sm">{settingsT("common.save")}</Button>
                          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(null)}>
                            {settingsT("common.cancel")}
                          </Button>
                        </>
                      )}
                    </form>
                  ) : (
                    <div className={`truncate ${SETTINGS_ROW_LABEL_CLASS}`}>{device.name}</div>
                  )}
                  {renaming && renameError ? (
                    <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{renameError}</p>
                  ) : null}
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
                    {/* D13: paired is not connected. Only a device heard from
                        within the online window is called connected. */}
                    {waiting ? (
                      <StatusPill tone="warning" data-presence="waiting">{settingsT("settings.connections.waitingForApproval")}</StatusPill>
                    ) : online ? (
                      <StatusPill tone="success" data-presence="online">{settingsT("settings.connections.connectedNow")}</StatusPill>
                    ) : (
                      <StatusPill tone="neutral" dot data-presence="offline">
                        {settingsT("settings.connections.lastSeen")}{" "}{formatCodevalancheMobileDeviceLastSeen(input.formatLastSeen(device.lastSeenAt))}
                      </StatusPill>
                    )}
                    {device.deviceKind ? (
                      <span>{settingsT(device.deviceKind === "browser"
                        ? "settings.connections.deviceKindBrowser"
                        : device.deviceKind === "pc"
                          ? "settings.connections.deviceKindPc"
                          : "settings.connections.deviceKindPhone")}</span>
                    ) : null}
                  </div>
                  {waiting ? (
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="codevalanche-mobile-bridge-device-match">
                      <span
                        dir="ltr"
                        aria-label={settingsT("settings.connections.matchNumberLabel")}
                        className="font-mono text-platform-body font-semibold tabular-nums cv-match-number text-[var(--cv-fg)]"
                      >
                        {device.matchNumber}
                      </span>
                      <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                        {settingsT("settings.connections.matchNumberCheck", { name: device.name })}
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
              {renaming || actionsHidden ? null : waiting ? (
                <div className="flex shrink-0 flex-wrap justify-end gap-2">
                  {input.onApprove ? (
                    <Button type="button" size="sm" onClick={() => input.onApprove?.(device.deviceId)}>
                      {settingsT("settings.connections.allowDevice")}
                    </Button>
                  ) : null}
                  <Button type="button" variant="outline" size="sm" onClick={() => input.onRevoke(device.deviceId)}>
                    {settingsT("settings.connections.refuseDevice")}
                  </Button>
                </div>
              ) : (
                <div className="flex shrink-0 flex-wrap justify-end gap-2">
                  {input.onRename ? (
                    <Button type="button" variant="ghost" size="sm" onClick={() => startRename(device)}>
                      {settingsT("settings.connections.renameDevice")}
                    </Button>
                  ) : null}
                  <Button type="button" variant="outline" size="sm" onClick={() => input.onRevoke(device.deviceId)}>
                    {settingsT("settings.connections.revokeAccess")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/**
 * The device's family, drawn beside its name (owner 12 Oct). Decorative: the
 * words next to it already say what it is. A browser gets the globe; a phone
 * the brand its platform or name vouches for, and the plain phone otherwise.
 */
function DeviceGlyph({ device, renaming }: { device: BridgeDevice; renaming: boolean }) {
  const platform = device.deviceKind === "browser"
    ? "browser"
    : device.deviceKind === "pc"
      ? "pc"
      : resolveCodevalancheMobileDevicePlatform(device.name, device.platform)
  const common = {
    "aria-hidden": true,
    focusable: false,
    viewBox: "0 0 24 24",
    "data-device-platform": platform,
    className: `${renaming ? "mt-2.5" : "mt-0.5"} size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]`,
  } as const
  const Glyph = platform === "pc" ? Monitor : platform === "browser" ? Globe : platform === "android" ? AndroidBrand : platform === "ios" ? AppleBrand : Smartphone
  return <Glyph {...common} />
}
