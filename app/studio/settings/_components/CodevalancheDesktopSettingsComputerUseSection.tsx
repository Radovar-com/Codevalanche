"use client"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"
import { LoadingState, EmptyState, InlineError } from "@/components/ui/screen-states"

import { CodevalancheSettingsRow } from "@/app/studio/settings/_components/CodevalancheSettingsRow"

import { useEffect, useState, type ReactNode } from "react"
import {
  Accessibility,
  MonitorCog,
  ScreenShare,
  ShieldBan,
  ShieldCheck,
  Square,
  Trash2,
} from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { CodevalancheDesktopComputerUseSettings } from
  "@/lib/desktop/codevalancheDesktopSettings.ts"
import type { CodevalancheComputerUseApplicationRule } from "@/lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import { readComputerStop, readPermissionSettingsOpened } from "@/lib/generated/contracts/computer-display-results.ts"
import { readRuleRevoked, readRuleUpserted } from "@/lib/generated/contracts/computer-rule-display.ts"
import { readComputerUseStatus } from "@/lib/generated/contracts/computer-status-display.ts"
import { CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES } from
  "@/lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { cn } from "@/lib/utils"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import {
  buildCodevalancheDesktopComputerUseSettingsView,
  codevalancheComputerUseActionFailureKey,
  isCodevalancheComputerUseUnsupportedOnDesktop,
  type CodevalancheDesktopComputerUseAuthorityView,
} from "./codevalancheDesktopComputerUseSettingsModel.ts"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"

type ComputerUseSettingsBridge = Readonly<{
  computerUseStatus: () => Promise<unknown>
  computerUseOpenPermissionSettings: (permission: "screen_recording" | "accessibility") => Promise<unknown>
  computerUseUpsertRule: (input: { appId: string; decision: "deny" }) => Promise<unknown>
  computerUseRevokeRule: (grantId: string) => Promise<unknown>
  computerUseStop: () => Promise<unknown>
}>

const CODEVALANCHE_COMPUTER_USE_SETTINGS_TEST_ID =
  "codevalanche-computer-use-settings"

export function CodevalancheDesktopSettingsComputerUseSection(input: {
  settings: CodevalancheDesktopComputerUseSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange: (next: CodevalancheDesktopComputerUseSettings) => void
}) {
  const [authority, setAuthority] = useState<ReturnType<typeof computerUseAuthorityFrom>>({
    capabilities: CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES,
    // Kept apart from its details, so Stop stays when those cannot be read.
    sessionRunning: false,
    activeSession: null,
    rules: [],
    apps: [],
  })
  const [loading, setLoading] = useState(true)
  const [actionError, setActionError] = useState<CodevalancheSettingsMessage | null>(null)
  const [bridge, setBridge] = useState<ComputerUseSettingsBridge | null>(null)
  // #209: removing an app's rule changes what the agent may do with that app
  // (an allowed app is asked about again, a denied one can be asked for again),
  // so the rule is named and the removal asked for first. The rule stays set
  // while the dialog fades out, so its text does not change under the eye.
  const [removingRule, setRemovingRule] = useState<CodevalancheComputerUseApplicationRule | null>(null)
  const [removeRuleConfirmOpen, setRemoveRuleConfirmOpen] = useState(false)
  const askBeforeRemovingRule = (rule: CodevalancheComputerUseApplicationRule) => {
    setRemovingRule(rule)
    setRemoveRuleConfirmOpen(true)
  }

  async function refresh() {
    if (!bridge) {
      setLoading(false)
      return
    }
    try {
      const snapshot = readComputerUseStatus(await bridge.computerUseStatus())
      setAuthority(computerUseAuthorityFrom(snapshot))
      setActionError(statusProblem(snapshot))
    } catch {
      setActionError(createCodevalancheSettingsMessage("settings.computerUse.statusUnreadable"))
    } finally {
      setLoading(false)
    }
  }

  // Read once when the page opens, and again when the switch has been saved
  // on or off: turning Computer Use on is what makes the host start and the
  // app lists appear, so the page must not keep the "off" answer. No timer.
  const statusKey = input.isSaving ? "saving" : input.settings.enabled ? "on" : "off"
  useEffect(() => {
    if (statusKey === "saving") return
    let active = true
    const nextBridge = readComputerUseBridge()
    setBridge(nextBridge)
    if (!nextBridge) {
      setLoading(false)
      return
    }
    void nextBridge.computerUseStatus().then((answer) => {
      if (!active) return
      const snapshot = readComputerUseStatus(answer)
      setAuthority(computerUseAuthorityFrom(snapshot))
      setActionError(statusProblem(snapshot))
    }).catch(() => {
      if (active) {
        setActionError(createCodevalancheSettingsMessage("settings.computerUse.statusUnreadable"))
      }
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => {
      active = false
    }
  }, [statusKey])

  const view = buildCodevalancheDesktopComputerUseSettingsView({
    preferences: input.settings,
    authority,
  })
  const preferenceDisabled = input.isSaving || !input.canSave
  const unsupportedHere = isCodevalancheComputerUseUnsupportedOnDesktop(readCodevalancheDesktopModeFromGlobal().platform)

  async function openPermission(permission: "screen_recording" | "accessibility") {
    if (!bridge) return
    const result = readPermissionSettingsOpened(await bridge.computerUseOpenPermissionSettings(permission))
    setActionError(result.ok ? null : createCodevalancheSettingsMessage(codevalancheComputerUseActionFailureKey(result.error, "settings.computerUse.permissionPageOpenFailed")))
    if (result.ok) await refresh()
  }

  async function revoke(rule: CodevalancheComputerUseApplicationRule) {
    if (!bridge) return
    const result = readRuleRevoked(await bridge.computerUseRevokeRule(rule.grantId))
    setActionError(result.ok ? null : createCodevalancheSettingsMessage(codevalancheComputerUseActionFailureKey(result.error, "settings.computerUse.ruleRemoveFailed")))
    if (result.ok) await refresh()
  }

  async function deny(appId: string) {
    if (!bridge) return
    const result = readRuleUpserted(await bridge.computerUseUpsertRule({ appId, decision: "deny" }))
    setActionError(result.ok ? null : createCodevalancheSettingsMessage(codevalancheComputerUseActionFailureKey(result.error, "settings.computerUse.appDenyFailed")))
    if (result.ok) await refresh()
  }

  async function stopSession() {
    if (!bridge) return
    const result = readComputerStop(await bridge.computerUseStop())
    setActionError(result.ok ? null : createCodevalancheSettingsMessage(codevalancheComputerUseActionFailureKey(result.error, "settings.computerUse.stopFailed")))
    if (result.ok) await refresh()
  }

  return (
    <section
      className={SETTINGS_PAGE_CLASS}
      data-testid={CODEVALANCHE_COMPUTER_USE_SETTINGS_TEST_ID}
    >
      {/* Owner, 12 Oct 2026: a title only. The "what the agent can do in each app" paragraph
          is retired too; each allowed app's row still names its control level. */}
      <header className="flex items-center gap-2">
        <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.computerUse.title")}</h2>
        <span className="rounded-[var(--cv-radius-pill)] bg-[var(--cv-surface-raised)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-muted)]">
          {settingsT("settings.computerUse.beta")}
        </span>
      </header>

      {unsupportedHere ? (
        <p data-testid="codevalanche-computer-use-unavailable-here" className="text-platform-caption text-[var(--cv-fg-secondary)]">
          {settingsT("settings.computerUse.unavailableOnLinux")}
        </p>
      ) : (
      <>
      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      <SettingsCard>
        <ToggleRow
          icon={<MonitorCog className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.computerUse.enableTitle")}
          description={settingsT("settings.computerUse.asksInConversation")}
          checked={input.settings.enabled}
          disabled={preferenceDisabled}
          onCheckedChange={(enabled) => input.onChange({ ...input.settings, enabled })}
        />
        {/* "Restore hidden apps when the agent finishes" was removed (CU-10):
            the host never hides an app, so the switch did nothing. */}
      </SettingsCard>

      {input.settings.enabled ? (
      <>
      <CodevalancheComputerUseCapabilities capabilities={authority.capabilities} />

      {view.platform === "macos" ? (
        <div className={SETTINGS_GROUP_CLASS}>
          <SectionLabel title={settingsT("settings.computerUse.macosPermissionsTitle")} />
          <SettingsCard>
            <PermissionRow
              icon={<ScreenShare className="size-[var(--cv-icon-lg)]" />}
              title={settingsT("settings.computerUse.screenRecording")}
              granted={authority.capabilities.screenRecordingPermission === "granted"}
              onOpen={() => void openPermission("screen_recording")}
              disabled={!bridge}
            />
            <PermissionRow
              icon={<Accessibility className="size-[var(--cv-icon-lg)]" />}
              title={settingsT("settings.computerUse.accessibility")}
              granted={authority.capabilities.accessibilityPermission === "granted"}
              onOpen={() => void openPermission("accessibility")}
              disabled={!bridge}
            />
          </SettingsCard>
        </div>
      ) : null}

      {authority.sessionRunning ? (
        <div className="flex items-center justify-between gap-4 rounded-[var(--cv-radius-panel)] border border-[var(--cv-warning)] bg-[color-mix(in_srgb,var(--cv-warning)_8%,var(--cv-surface))] px-4 py-3">
          <div className="min-w-0">
            <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.computerUse.active")}</div>
            <p className="mt-1 truncate text-platform-caption text-[var(--cv-fg-muted)]">
              {view.activeSession?.target.title || settingsT("settings.computerUse.approvedApplication")}
            </p>
          </div>
          <Button variant="destructive" size="sm" onClick={() => void stopSession()} disabled={!bridge}>
            <Square className="mr-2 size-[var(--cv-icon)] fill-current" /> {settingsT("settings.computerUse.stop")}
          </Button>
        </div>
      ) : null}

      <ApplicationRuleSection
        onRefresh={() => void refresh()}
        title={settingsT("settings.computerUse.alwaysAllowedApps")}
        empty={settingsT("settings.computerUse.noneAlwaysAllowed")}
        icon={<ShieldCheck className="size-[var(--cv-icon)] text-[var(--cv-success)]" />}
        rules={view.alwaysAllowedApps}
        onRemove={askBeforeRemovingRule}
        disabled={!bridge}
      />

      <div className={SETTINGS_GROUP_CLASS}>
        <div className="flex items-end justify-between gap-4">
          <SectionLabel title={settingsT("settings.computerUse.deniedApps")} />
          <Select
            value=""
            disabled={!bridge || view.availableApps.length === 0}
            onValueChange={(appId) => {
              if (appId) void deny(appId)
            }}
          >
            <SelectTrigger presentation="caption-natural" size="default" aria-label={settingsT("settings.computerUse.addDeniedApplication")} className="max-w-[calc(var(--cv-u)*240)]">
              <SelectValue placeholder={settingsT("settings.computerUse.addApp")} />
            </SelectTrigger>
            <SelectContent>
              {view.availableApps.map((app) => (
                <SelectItem key={app.id} value={app.id}>{app.displayName}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <ApplicationRuleList
            onRefresh={() => void refresh()}
          empty={settingsT("settings.computerUse.noneDenied")}
          icon={<ShieldBan className="size-[var(--cv-icon)] text-[var(--cv-danger)]" />}
          rules={view.deniedApps}
          onRemove={askBeforeRemovingRule}
          disabled={!bridge}
        />
      </div>
      </>
      ) : null}
      </>
      )}

      {loading && !unsupportedHere ? <LoadingState label={settingsT("settings.computerUse.readingStatus")} /> : null}
      {actionError ? <InlineError>{translateCodevalancheSettingsMessage(actionError)}</InlineError> : null}
      <CodevalancheComputerUseRemoveRuleDialog
        open={removeRuleConfirmOpen}
        onOpenChange={setRemoveRuleConfirmOpen}
        rule={removingRule}
        onConfirm={() => {
          setRemoveRuleConfirmOpen(false)
          if (removingRule) void revoke(removingRule)
        }}
      />
    </section>
  )
}

function SettingsCard({ children }: { children: ReactNode }) {
  return <div className={SETTINGS_CARD_CLASS}>{children}</div>
}

/** A group heading is a title only (owner, 12 Oct 2026). */
function SectionLabel(input: { title: string }) {
  return <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{input.title}</h3>
}

function ToggleRow(input: {
  icon: ReactNode
  title: string
  description: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title} description={input.description} icon={input.icon} layout="icon">
      <Switch checked={input.checked} disabled={input.disabled} aria-label={input.title} onCheckedChange={input.onCheckedChange} />
    </CodevalancheSettingsRow>
  )
}

function CapabilityCell(input: { label: string; available: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2">
      <span className={cn("h-2 w-2 rounded-[var(--cv-radius-pill)]", input.available ? "bg-[var(--cv-success)]" : "bg-[var(--cv-border-strong)]")} />
      <span className="text-platform-caption font-medium text-[var(--cv-fg-secondary)]">{input.label}</span>
    </div>
  )
}

function PermissionRow(input: { icon: ReactNode; title: string; granted: boolean; disabled: boolean; onOpen: () => void }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0">
      <div className="flex items-center gap-3">
        <span className="text-[var(--cv-fg-muted)]">{input.icon}</span>
        <div>
          <div className={SETTINGS_ROW_LABEL_CLASS}>{input.title}</div>
          <div className={cn("mt-1 text-platform-caption", input.granted ? "text-[var(--cv-success)]" : "text-[var(--cv-danger)]")}>
            {input.granted ? settingsT("settings.computerUse.granted") : settingsT("settings.computerUse.required")}
          </div>
        </div>
      </div>
      {!input.granted ? <Button variant="secondary" size="sm" disabled={input.disabled} onClick={input.onOpen}>{settingsT("settings.computerUse.openSettings")}</Button> : null}
    </div>
  )
}

function ApplicationRuleSection(input: {
  onRefresh: () => void
  title: string
  empty: string
  icon: ReactNode
  rules: readonly CodevalancheComputerUseApplicationRule[]
  disabled: boolean
  onRemove: (rule: CodevalancheComputerUseApplicationRule) => void
}) {
  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <SectionLabel title={input.title} />
      <ApplicationRuleList {...input} />
    </div>
  )
}

function ApplicationRuleList(input: {
  onRefresh: () => void
  empty: string
  icon: ReactNode
  rules: readonly CodevalancheComputerUseApplicationRule[]
  disabled: boolean
  onRemove: (rule: CodevalancheComputerUseApplicationRule) => void
}) {
  return (
    <SettingsCard>
      {input.rules.length === 0 ? (
        <EmptyState message={input.empty} actionLabel={settingsT("common.refresh")} onAction={input.onRefresh} />
      ) : input.rules.map((rule) => (
        <div key={rule.grantId} className="flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0">
          <div className="flex min-w-0 items-center gap-3">
            {input.icon}
            <div className="min-w-0">
              <div className={cn("truncate", SETTINGS_ROW_LABEL_CLASS)}>{rule.displayName}</div>
              <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{computerUseControlTierLabel(rule.controlTier)}</p>
            </div>
          </div>
          <Button type="button" variant="danger-ghost" size="icon" aria-label={settingsT("settings.computerUse.removeApplication", { application: rule.displayName })} disabled={input.disabled} onClick={() => input.onRemove(rule)}>
            <Trash2 className="size-[var(--cv-icon)]" />
          </Button>
        </div>
      ))}
    </SettingsCard>
  )
}

function computerUseControlTierLabel(tier: CodevalancheComputerUseApplicationRule["controlTier"]): string {
  return settingsT(`settings.computerUse.controlTier.${tier}` as
    | "settings.computerUse.controlTier.full"
    | "settings.computerUse.controlTier.view_only"
    | "settings.computerUse.controlTier.click_only"
    | "settings.computerUse.controlTier.denied")
}

/** 1.1.67 proof, 13 Nov 2026: a refused status (`{ ok: false, error }`) carries
 *  no capabilities, rules or apps; passing it on as-is made the page throw and
 *  the whole window showed "This page couldn't load". Anything missing reads
 *  as "unavailable", and the error line under the title says why. */
function computerUseAuthorityFrom(snapshot: ReturnType<typeof readComputerUseStatus>): CodevalancheDesktopComputerUseAuthorityView & { sessionRunning: boolean } {
  const value = snapshot?.ok ? snapshot : null
  return {
    capabilities: value?.capabilities ?? CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES,
    sessionRunning: value?.sessionRunning ?? false,
    activeSession: value?.activeSession ?? null,
    rules: value?.rules ?? [],
    apps: value?.apps ?? [],
  }
}

function statusProblem(snapshot: ReturnType<typeof readComputerUseStatus>): CodevalancheSettingsMessage | null {
  if (snapshot?.ok && !snapshot.partial) return null
  return createCodevalancheSettingsMessage(snapshot && !snapshot.ok ? "settings.computerUse.authorityUnavailable" : "settings.computerUse.statusUnreadable")
}

function readComputerUseBridge(): ComputerUseSettingsBridge | null {
  if (typeof window === "undefined") return null
  const desktop = (window as unknown as {
    codevalancheDesktop?: Partial<ComputerUseSettingsBridge>
  }).codevalancheDesktop
  return desktop
    && typeof desktop.computerUseStatus === "function"
    && typeof desktop.computerUseOpenPermissionSettings === "function"
    && typeof desktop.computerUseUpsertRule === "function"
    && typeof desktop.computerUseRevokeRule === "function"
    && typeof desktop.computerUseStop === "function"
    ? desktop as ComputerUseSettingsBridge
    : null
}


export function CodevalancheComputerUseCapabilities({ capabilities }: {
  readonly capabilities: CodevalancheDesktopComputerUseAuthorityView["capabilities"]
}) {
  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <SectionLabel title={settingsT("settings.computerUse.nativeAuthorityTitle")} />
      <div className="grid gap-2 sm:grid-cols-4">
        <CapabilityCell label={settingsT("settings.computerUse.capture")} available={capabilities.capture} />
        <CapabilityCell label={settingsT("settings.computerUse.accessibility")} available={capabilities.accessibility} />
        <CapabilityCell label={settingsT("settings.computerUse.input")} available={capabilities.input} />
        <CapabilityCell label={settingsT("settings.computerUse.escapeStop")} available={capabilities.globalEscape} />
      </div>
    </div>
  )
}

export function CodevalancheComputerUseRemoveRuleDialog({ open, onOpenChange, rule, onConfirm }: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly rule: CodevalancheComputerUseApplicationRule | null
  readonly onConfirm: () => void
}) {
  return (
      <ConfirmDialog
        open={open}
        onOpenChange={onOpenChange}
        title={settingsT("settings.computerUse.removeRuleTitle")}
        objectName={rule?.displayName}
        description={settingsT(rule?.decision === "deny"
          ? "settings.computerUse.removeDeniedRuleBody"
          : "settings.computerUse.removeAllowedRuleBody")}
        confirmLabel={settingsT("common.remove")}
        cancelLabel={settingsT("common.cancel")}
        isPending={false}
        onConfirm={onConfirm}
        testId="codevalanche-computer-use-remove-rule-confirm"
      />
  )
}

export { ApplicationRuleSection as CodevalancheComputerUseApplicationRuleSection }
