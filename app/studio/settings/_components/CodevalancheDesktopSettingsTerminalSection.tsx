"use client"
import { gitSettingsSurface } from "../../../../lib/generated/contracts/workspace-routes/git-preferences.ts"
import { gitReadMethod, gitViews } from "../../../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { readWorkspaceGitSettings, type WorkspaceGitPreferences } from "../../../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { CodevalancheSettingsRow } from "@/app/studio/settings/_components/CodevalancheSettingsRow"

import { useCodevalancheWorkspaceGitSettingsRefresh } from "../../_components/useCodevalancheWorkspaceGitSettingsRefresh.ts"
import { CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"

import { createCodevalancheDesktopSettingsReadOrder } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS,
  normalizeCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopGitBranchPrefix,
  type CodevalancheDesktopDiffSettings,
  type CodevalancheDesktopGitSettings,
  type CodevalancheDesktopTerminalSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import {
  CODEVALANCHE_DESKTOP_SHELL_LABELS,
  listCodevalancheDesktopIntegratedShellOptions,
  resolveCodevalancheDesktopIntegratedShell,
  type CodevalancheDesktopDetectedShell,
} from "@/lib/desktop/codevalancheDesktopTerminalShellCatalog"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { formatCodevalancheStudioNumber } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_GROUP_TITLE_TRAILING_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from "@/lib/ui/settings-layout-styles"
import { InlineError } from "@/components/ui/screen-states"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts";

import { useCodevalancheDesktopDetectedShells } from "../../_components/useCodevalancheDesktopDetectedShells"

/**
 * Settings › Git › Terminal: the integrated terminal's shell.
 *
 * A titled group on the Git page, not a page of its own: one setting did not
 * earn its own menu entry (owner, 17 Oct 2026: "too many menus"). There is
 * deliberately no location or visibility switch here: the terminal lives in
 * the side panel (owner, 12 Oct 2026), and its control is the header's
 * terminal icon and the `toggle-terminal` keyboard command, where the user can
 * see what it does. And there is deliberately no "Inherit system terminal
 * profile" — the safe parts of the system environment are imported
 * automatically by the PTY environment allow-list, and the unsafe parts (every
 * credential) are withheld with no way for a setting to opt back in.
 */
type TerminalPreferencesProps = {
  settings: CodevalancheDesktopTerminalSettings | null
  disabled: boolean
  onChange?: (next: CodevalancheDesktopTerminalSettings) => void
}

function CodevalancheDesktopSettingsTerminalGroup(input: TerminalPreferencesProps) {
  const detection = useCodevalancheDesktopDetectedShells()
  return <CodevalancheDesktopSettingsTerminalPreferences {...input} detection={detection} />
}

export function CodevalancheDesktopSettingsTerminalPreferences(input: TerminalPreferencesProps & {
  detection: {
    shells: readonly CodevalancheDesktopDetectedShell[]
    probed: boolean
    failure?: string | null
    refresh?: () => void
  }
}) {
  const { detection } = input
  const settings = input.settings
  const disabled = input.disabled || !settings
  const shellOptions = listCodevalancheDesktopIntegratedShellOptions(
    detection.shells,
    settingsT("settings.terminal.integratedShellAuto"),
  )
  const resolution = settings
    ? resolveCodevalancheDesktopIntegratedShell({
      preference: settings.integratedShell,
      detected: detection.shells,
    })
    : null

  const unavailable = resolution?.unavailablePreference
  const unavailableLabel = unavailable ? settingsT("settings.terminal.integratedshellNotInstalled", {
    integratedShell: CODEVALANCHE_DESKTOP_SHELL_LABELS[unavailable],
  }) : undefined

  function patch(partial: Partial<CodevalancheDesktopTerminalSettings>) {
    if (!settings || disabled) return
    input.onChange?.({ ...settings, ...partial })
  }

  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid="terminal-settings-group">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.terminal.sectionTitle")}</h3>
      <div className={SETTINGS_CARD_CLASS}>
        <SettingsRow
          title={settingsT("settings.terminal.integratedShellLabel")}
          description={settingsT("settings.terminal.integratedShellDescription")}
          note={
            // Only a live fact earns a second line: "no shell detected" first,
            // since a picker there cannot work, then "your pick is gone".
            detection.probed && detection.shells.length === 0
              ? [unavailableLabel, settingsT("settings.terminal.integratedShellNoneDetected")].filter(Boolean).join(" ")
              : resolution?.reason === "preference_not_detected"
                ? [settingsT("settings.terminal.integratedShellPreferenceUnavailable"), shellOptions[0].label].join(" ")
                : null
          }
        >
          {detection.failure ? (
            <div className="flex items-center gap-2">
              <InlineError>{settingsT("settings.dialog.couldNotRefreshDesktopSettings")}</InlineError>
              <Button type="button" size="sm" variant="outline" onClick={detection.refresh}>{settingsT("common.refresh")}</Button>
            </div>
          ) : detection.probed && detection.shells.length > 0 ? <Select
            value={settings?.integratedShell ?? "auto"}
            disabled={disabled}
            onValueChange={value => {
              const option = shellOptions.find(entry => entry.value === value)
              if (option) patch({ integratedShell: option.value })
            }}
          >
            <SelectTrigger presentation="caption" size="default"
              aria-label={settingsT("settings.terminal.integratedShellLabel")}
              data-testid="terminal-integrated-shell"
              className="min-w-48 max-w-md shrink-0"
            >
              <SelectValue>{unavailableLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {shellOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select> : null}
          {detection.probed && detection.refresh && (unavailable || !detection.shells.length) ? (
            <Button type="button" size="sm" variant="outline" onClick={detection.refresh}>{settingsT("common.refresh")}</Button>
          ) : null}
        </SettingsRow>
      </div>
    </section>
  )
}

/**
 * Settings › Git (formerly Source Control).
 *
 * One page title, then titled groups: Diffs (the GLOBAL default for hiding
 * whitespace-only changes — every diff surface carries its own override, and
 * an override never writes back here, see `codevalancheDesktopDiffWhitespace.ts`),
 * the app-wide Git preferences, this workspace's overrides, and the integrated
 * terminal's shell (folded in from the retired Terminal page, 17 Oct 2026).
 */
export function CodevalancheDesktopSettingsSourceControlSection(input: {
  settings: CodevalancheDesktopDiffSettings | null
  /** App-wide Git preferences; `null` while settings are loading. */
  gitSettings?: CodevalancheDesktopGitSettings | null
  /**
   * The integrated terminal's settings. The Terminal group renders only when
   * `showTerminal` is true: a browser viewer of this PC is never offered the
   * PC's shell, and never probes which shells the PC has.
   */
  terminalSettings?: CodevalancheDesktopTerminalSettings | null
  showTerminal?: boolean
  onTerminalChange?: (next: CodevalancheDesktopTerminalSettings) => void
  /** The open workspace, for the per-workspace override card. */
  workspaceId?: string | null
  workspaceName?: string | null
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry?: () => void
  onChange?: (next: CodevalancheDesktopDiffSettings) => void
  onGitChange?: (next: CodevalancheDesktopGitSettings) => void
}) {
  const settings = input.settings
  const disabled = input.isSaving || !input.canSave || !settings

  return (
    <section className={SETTINGS_PAGE_CLASS} data-settings-section="sourceControl">
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.git.sectionTitle")}</h2>

      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      <section className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.sourceControl.diffsGroupTitle")}</h3>
        <div className={SETTINGS_CARD_CLASS}>
          <SettingsRow
            title={settingsT("settings.sourceControl.ignoreWhitespaceLabel")}
            description={settingsT("settings.sourceControl.ignoreWhitespaceDescription")}
          >
            <Switch
              checked={settings?.ignoreWhitespaceByDefault === true}
              disabled={disabled}
              aria-label={settingsT("settings.sourceControl.ignoreWhitespaceLabel")}
              data-testid="source-control-ignore-whitespace"
              onCheckedChange={(checked) => {
                if (!settings) return
                input.onChange?.({ ...settings, ignoreWhitespaceByDefault: checked })
              }}
            />
          </SettingsRow>
        </div>
      </section>

      <section className={SETTINGS_GROUP_CLASS}>
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.git.appDefaultsTitle")}</h3>
        <CodevalancheDesktopSettingsGitCard
          settings={input.gitSettings ?? null}
          disabled={input.isSaving || !input.canSave}
          onChange={input.onGitChange}
        />
      </section>
      <CodevalancheDesktopSettingsWorkspaceGitCard
        workspaceId={input.workspaceId ?? null}
        workspaceName={input.workspaceName ?? null}
        disabled={input.isSaving}
      />
      {input.showTerminal ? (
        <CodevalancheDesktopSettingsTerminalGroup
          settings={input.terminalSettings ?? null}
          disabled={input.isSaving || !input.canSave}
          onChange={input.onTerminalChange}
        />
      ) : null}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Git settings card (app-wide) and the per-workspace override card
// ---------------------------------------------------------------------------

type GitFieldKind = "switch" | "select" | "text" | "textarea"

type GitField = {
  readonly key: keyof CodevalancheDesktopGitSettings
  readonly kind: GitFieldKind
  readonly label: CodevalancheSettingsTranslationKey
  readonly description: CodevalancheSettingsTranslationKey
  readonly options?: readonly { readonly value: string; readonly label: CodevalancheSettingsTranslationKey }[]
  readonly placeholder?: CodevalancheSettingsTranslationKey
}

const GIT_FIELDS: readonly GitField[] = [
  { key: "branchPrefix", kind: "text", label: "settings.git.branchPrefixLabel", description: "settings.git.branchPrefixDescription", placeholder: "settings.git.branchPrefixPlaceholder" },
  {
    key: "pullRequestMergeMethod",
    kind: "select",
    label: "settings.git.mergeMethodLabel",
    description: "settings.git.mergeMethodDescription",
    options: [
      { value: "merge", label: "settings.git.mergeMethodMerge" },
      { value: "squash", label: "settings.git.mergeMethodSquash" },
      { value: "rebase", label: "settings.git.mergeMethodRebase" },
    ],
  },
  { key: "forcePushWithLease", kind: "switch", label: "settings.git.forcePushWithLeaseLabel", description: "settings.git.forcePushWithLeaseDescription" },
  { key: "createDraftPullRequests", kind: "switch", label: "settings.git.createDraftLabel", description: "settings.git.createDraftDescription" },
  { key: "watchAndFixPullRequests", kind: "switch", label: "settings.git.watchAndFixLabel", description: "settings.git.watchAndFixDescriptionKept" },
  { key: "autoMergeWhenReady", kind: "switch", label: "settings.git.autoMergeLabel", description: "settings.git.autoMergeDescription" },
  { key: "watchInstructions", kind: "textarea", label: "settings.git.watchInstructionsLabel", description: "settings.git.watchInstructionsDescription", placeholder: "settings.git.instructionsPlaceholder" },
  { key: "commitInstructions", kind: "textarea", label: "settings.git.commitInstructionsLabel", description: "settings.git.commitInstructionsDescription", placeholder: "settings.git.instructionsPlaceholder" },
  { key: "pullRequestInstructions", kind: "textarea", label: "settings.git.pullRequestInstructionsLabel", description: "settings.git.pullRequestInstructionsDescription", placeholder: "settings.git.instructionsPlaceholder" },
]

type GitSettingsSources = WorkspaceGitPreferences["sources"]

/**
 * One Git field, rendered the same way in the app-wide card and in the
 * workspace card. Text fields keep a local draft and save on blur or Save, so
 * a settings write does not happen on every keystroke of an instruction.
 */
function GitFieldRow(input: {
  readonly field: GitField
  readonly value: string | boolean
  readonly disabled: boolean
  readonly source?: "workspace" | "app"
  readonly testIdPrefix: string
  readonly onChange: (value: string | boolean) => void
  readonly onUseAppDefault?: () => void
}) {
  const { field } = input
  const testId = `${input.testIdPrefix}-${field.key}`
  const [draft, setDraft] = useState<string>(typeof input.value === "string" ? input.value : "")
  useEffect(() => {
    setDraft(typeof input.value === "string" ? input.value : "")
  }, [input.value])
  const dirty = (field.kind === "text" || field.kind === "textarea") && draft !== input.value
  const invalidPrefix = field.key === "branchPrefix" && Boolean(draft.trim()) && !normalizeCodevalancheDesktopGitBranchPrefix(draft)
  const overridden = input.source === "workspace"
  const note = input.source
    ? overridden
      ? settingsT("settings.git.overriddenHere")
      : settingsT("settings.git.useAppDefault")
    : null

  return (
    <SettingsRow title={settingsT(field.label)} description={settingsT(field.description)} note={invalidPrefix ? settingsT("settings.git.prefixInvalid") : note}>
      {field.kind === "switch" ? (
        <Switch
          checked={input.value === true}
          disabled={input.disabled}
          aria-label={settingsT(field.label)}
          data-testid={`${input.testIdPrefix}-${field.key}`}
          onCheckedChange={(checked) => input.onChange(checked)}
        />
      ) : null}
      {field.kind === "select" ? (
        <Select
          value={String(input.value)}
          disabled={input.disabled}
          onValueChange={(value) => input.onChange(value)}
        >
          <SelectTrigger aria-label={settingsT(field.label)} data-testid={`${input.testIdPrefix}-${field.key}`} className="min-w-48 max-w-md">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(field.options ?? []).map((option) => (
              <SelectItem key={option.value} value={option.value}>{settingsT(option.label)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      {field.kind === "text" ? (
        <Input
          value={draft}
          disabled={input.disabled}
          aria-label={settingsT(field.label)}
          dir={field.key === "branchPrefix" ? "ltr" : undefined}
          placeholder={field.placeholder ? settingsT(field.placeholder) : undefined}
          data-testid={`${input.testIdPrefix}-${field.key}`}
          className="w-[calc(var(--cv-u)*208)]"
          onChange={(event) => setDraft(event.target.value)}
          aria-invalid={invalidPrefix}
          onBlur={() => {
            if (!dirty || invalidPrefix) return
            const value = draft.trim()
            setDraft(value)
            if (value !== input.value) input.onChange(value)
          }}
          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }}
        />
      ) : null}
      {field.kind === "textarea" ? (
        <div className="flex w-full flex-col items-end gap-2 sm:w-[calc(var(--cv-u)*320)]">
          <Textarea
            value={draft}
            maxLength={CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS}
            aria-describedby={testId + "-count"}
            disabled={input.disabled}
            aria-label={settingsT(field.label)}
            placeholder={field.placeholder ? settingsT(field.placeholder) : undefined}
            data-testid={`${input.testIdPrefix}-${field.key}`}
            className="w-full"
            onChange={(event) => setDraft(event.target.value)}
          />
          <span id={testId + "-count"} data-testid={testId + "-count"} className="text-platform-caption text-[var(--cv-fg-muted)]">
            {formatCodevalancheStudioNumber(draft.length)} / {formatCodevalancheStudioNumber(CODEVALANCHE_DESKTOP_GIT_INSTRUCTIONS_MAX_CHARS)}
          </span>
          {dirty ? (
            <Button type="button" size="sm" variant="secondary" data-testid={testId + "-save"} onClick={() => input.onChange(draft)}>
              {settingsT("settings.git.save")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {overridden && input.onUseAppDefault ? (
        <Button type="button" size="sm" variant="ghost" data-testid={testId + "-use-app-default"} onClick={input.onUseAppDefault} disabled={input.disabled}>
          {settingsT("settings.git.useAppDefault")}
        </Button>
      ) : null}
    </SettingsRow>
  )
}

function visibleGitFields(settings: CodevalancheDesktopGitSettings | null, sources?: GitSettingsSources) {
  return GIT_FIELDS.filter(({ key }) => {
    if (key !== "watchInstructions" && key !== "autoMergeWhenReady") return true
    // Keep saved values and project overrides reachable even when watching is paused.
    return settings?.watchAndFixPullRequests || Boolean(settings?.[key]) || sources?.[key] === "workspace"
  })
}

export function CodevalancheDesktopSettingsGitCard(input: {
  readonly settings: CodevalancheDesktopGitSettings | null
  readonly disabled: boolean
  readonly onChange?: (next: CodevalancheDesktopGitSettings) => void
}) {
  const settings = input.settings
  return (
    <div className={SETTINGS_CARD_CLASS} data-testid="git-settings-card">
      {visibleGitFields(settings).map((field) => (
        <GitFieldRow
          key={field.key}
          field={field}
          value={settings ? settings[field.key] : field.kind === "switch" ? false : ""}
          disabled={input.disabled || !settings}
          testIdPrefix="git-setting"
          onChange={(value) => {
            if (!settings) return
            input.onChange?.(normalizeCodevalancheDesktopGitSettings({ ...settings, [field.key]: value }))
          }}
        />
      ))}
    </div>
  )
}

/**
 * The per-workspace override card. It reads and writes THROUGH the workspace
 * git route, which is the one resolver every workflow uses, so what this card
 * shows as "effective" is exactly what a commit or a pull request will read.
 */
export function CodevalancheDesktopSettingsWorkspaceGitCard(input: {
  readonly workspaceId: string | null
  readonly workspaceName: string | null
  readonly disabled: boolean
}) {
  const workspaceId = input.workspaceId
  const scope = useMemo(() => ({ workspaceId, order: createCodevalancheDesktopSettingsReadOrder(workspaceId) }), [workspaceId])
  const activeScope = useRef<typeof scope | null>(null)
  useLayoutEffect(() => {
    activeScope.current = scope
    return () => { activeScope.current = null }
  }, [scope])
  const [view, setView] = useState<{
    scope: typeof scope | null
    readFailed: boolean
    settings: WorkspaceGitPreferences | null
    error: string | null
    saving: ReadonlySet<string>
  }>({ scope: null, settings: null, readFailed: false, error: null, saving: new Set() })
  const { settings, error } = view.scope === scope ? view : { settings: null, error: null }
  const busy = workspaceId !== null && view.saving.has(workspaceId)

  const load = useCallback(async () => {
    if (!workspaceId || activeScope.current !== scope) return
    const token = scope.order.begin()
    try {
      const response = await requestCodevalancheRoute(`${codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)}?view=${gitViews.settings}`, { method: gitReadMethod, cache: "no-store" })
      const settings = readWorkspaceGitSettings(await response.json().catch(() => null), response.ok)
      if (!settings) throw new CodevalancheSettingsError("unreadable")
      if (activeScope.current !== scope || !scope.order.isCurrent(token)) return
      setView((previous) => ({ ...previous, scope, settings, readFailed: false, error: null }))
    } catch {
      if (activeScope.current !== scope || !scope.order.isCurrent(token)) return
      // What this workspace already showed is still the last thing read.
      setView((previous) => ({
        ...previous,
        scope,
        settings: previous.scope === scope ? previous.settings : null,
        readFailed: true,
        error: settingsT("settings.git.overridesFailed"),
      }))
    }
  }, [scope, workspaceId])

  useEffect(() => { void load() }, [load])
  useCodevalancheWorkspaceGitSettingsRefresh(workspaceId, load)

  const patch = useCallback(async (key: keyof CodevalancheDesktopGitSettings, value: string | boolean | null) => {
    if (!workspaceId || busy || view.readFailed || !settings || activeScope.current !== scope) return
    setView((previous) => ({ ...previous, saving: new Set(previous.saving).add(workspaceId) }))
    const saved = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ surface: gitSettingsSurface, patch: { [key]: value } }),
    }).then(async response => {
      return readWorkspaceGitSettings(await response.json(), response.ok, { key, value })
    }).catch(() => null)
    const current = activeScope.current
    const writerScope = current?.workspaceId === workspaceId ? current : null
    // A confirmed save supersedes reads for its workspace, including after a return to it.
    if (saved && writerScope) writerScope.order.adopt()
    setView((previous) => {
      const saving = new Set(previous.saving)
      saving.delete(workspaceId)
      if (!writerScope) return { ...previous, saving }
      const previousSettings = previous.scope === writerScope ? previous.settings : null
      return {
        scope: writerScope,
        settings: saved ?? previousSettings,
        readFailed: !saved && previous.readFailed,
        error: saved ? null : settingsT("settings.git.overridesFailed"),
        saving,
      }
    })
  }, [busy, scope, settings, view.readFailed, workspaceId])

  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid="git-workspace-settings">
      {/* A title only; the workspace it applies to rides on the title line (owner, 12 Oct 2026). */}
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.git.workspaceOverridesTitle")}</h3>
        {workspaceId ? <span className={SETTINGS_GROUP_TITLE_TRAILING_CLASS}>{input.workspaceName || workspaceId}</span> : null}
      </div>
      {workspaceId ? null : (
        <div className={SETTINGS_CARD_CLASS}>
          <p className="px-4 py-3 text-platform-caption text-[var(--cv-fg-muted)]">
            {settingsT("settings.git.overrideUnavailable")}
          </p>
        </div>
      )}
      {error ? <InlineError>{error}</InlineError> : null}
      {workspaceId && settings ? (
        <div className={SETTINGS_CARD_CLASS}>
          {visibleGitFields(settings.effective, settings.sources).map((field) => (
            <GitFieldRow
              key={field.key}
              field={field}
              value={settings.effective[field.key]}
              source={settings.sources[field.key]}
              disabled={input.disabled || busy || view.readFailed}
              testIdPrefix="git-workspace-setting"
              onChange={(value) => void patch(field.key, value)}
              onUseAppDefault={() => void patch(field.key, null)}
            />
          ))}
        </div>
      ) : null}
    </section>
  )
}

/** One row: the label, one line that adds to it, and a status note only while one is true. */
function SettingsRow(input: {
  title: string
  description: string
  note?: string | null
  children: ReactNode
}) {
  return (
    <CodevalancheSettingsRow title={input.title} description={input.description} layout="grid" note={input.note}>
      {input.children}
    </CodevalancheSettingsRow>
  )
}
