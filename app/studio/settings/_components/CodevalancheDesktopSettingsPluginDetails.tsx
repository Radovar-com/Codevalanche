"use client"

import { McpEvidence, type ToolReceipt } from "./CodevalancheSettingsMcpEvidence.tsx"
import type { CodevalancheDesktopPluginsSnapshot } from "./codevalancheDesktopPluginsSectionModel.ts"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { DialogSurface } from "@/components/ui/dialog"
import { ExternalLink, X } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS } from "@/lib/desktop/plugins/index.ts"
import type { CodevalancheDesktopPluginHarness } from "@/lib/desktop/codevalancheDesktopPluginRegistry.ts"
import { asCodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { CodevalancheDesktopPluginIcon } from "./CodevalancheDesktopPluginIcons.tsx"
import { PluginAccessPreview } from "./PluginAccessPreview.tsx"
import {
  createCodevalancheDesktopPluginsLabels,
  openCodevalancheDesktopConnectorSignInPage,
  summarizeCodevalancheDesktopPluginTransport,
  type CodevalancheDesktopPluginsRow,
} from "./codevalancheDesktopPluginsSectionModel.ts"

const {
  availabilityLabel, kindLabel, hostedSignInNote, connectorStatusText,
  connectorActionLabel, installHint, settingsStateLabel, harnessNames,
} = createCodevalancheDesktopPluginsLabels(
  (key, values) => settingsT(asCodevalancheSettingsTranslationKey(key), values),
  CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS,
)

function managedNote(
  row: CodevalancheDesktopPluginsRow,
  unenforceable: readonly CodevalancheDesktopPluginHarness[] = [],
): string | null {
  if (row.toggle === "harness-managed" && row.entry) {
    const owner = row.entry.origin === "codex"
      ? CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS.codex
      : CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS["claude-code"]
    return settingsT("settings.plugins.harnessManaged", { harness: owner })
  }
  if (unenforceable.length > 0) {
    return settingsT("settings.plugins.controlNotApplicable", { harness: harnessNames(unenforceable) })
  }
  if (row.toggle === "settings-managed") {
    return row.settingsSection === "browser"
      ? settingsT("settings.plugins.browserManaged")
      : settingsT("settings.plugins.computerUseManaged")
  }
  if (row.toggle === "builtin") return settingsT("settings.plugins.builtinManaged")
  return null
}

export type GitHubReceipt = ToolReceipt & { login: string; repository?: string; push?: boolean | null; testedTool?: string }

type GitHubCheck = (input: Record<string, unknown>) => Promise<boolean>
function GitHubAccess({ installed, scoped, submit }: { installed: boolean; scoped: boolean; submit: GitHubCheck }) {
  const [repo, setRepo] = useState("")
  const [secret, setSecret] = useState("")
  const [status, setStatus] = useState<"idle" | "checking" | "failed">("idle")
  return <form className="space-y-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] p-3 text-sm" onSubmit={async event => {
    event.preventDefault()
    if (status === "checking") return
    setStatus("checking")
    setSecret("")
    try {
      const ok = await submit(installed ? { action: "verify_github", repository: repo.trim() }
        : { action: "connect_github", repository: repo.trim(), secret: secret.trim() })
      setStatus(ok ? "idle" : "failed")
    } catch { setStatus("failed") }
  }}>
    <p className="text-xs text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.access.githubHint")}</p>
    <p className="text-xs text-[var(--cv-fg-secondary)]">{settingsT("settings.plugins.proof.github")}</p>
    {!installed ? <>
      <div className="flex items-center justify-between">
        <strong>{settingsT(scoped ? "settings.plugins.workspaceBadge" : "settings.plugins.access.all")}</strong>
        <Button type="button" size="sm" variant="outline" onClick={()=>void openCodevalancheDesktopConnectorSignInPage("https://github.com/settings/personal-access-tokens/new",window)}>{settingsT("settings.plugins.access.token")} <ExternalLink aria-hidden="true" className="size-[var(--cv-icon)]"/></Button>
      </div>
      <Input data-testid="github-secret" type="password" autoComplete="off" required minLength={8}
        value={secret} onChange={e => setSecret(e.target.value)}
        aria-label={settingsT("settings.plugins.access.token")} placeholder={settingsT("settings.plugins.access.token")}/>
    </> : null}
    <Input data-testid="github-repo" autoComplete="off" value={repo} onChange={e => setRepo(e.target.value)}
      aria-label={settingsT("settings.plugins.access.repo")} placeholder={settingsT("settings.plugins.access.repo")}/>
    {status === "failed" ? <p role="alert">{settingsT("settings.plugins.access.failed")}</p> : null}
    {status === "checking" ? <p role="status">{settingsT("settings.plugins.loading")}</p> :
      <Button data-testid="github-check" size="sm" type="submit">{settingsT(installed ? "settings.aiConnections.verify" : "settings.plugins.connector.connect")}</Button>}
  </form>
}

export function PluginDetailsDrawer(input: {
  workspaceName?: string | null
  launch?: CodevalancheDesktopPluginsSnapshot["launch"]
  onRefresh?: () => void
  loadError?: string | null
  onVerifyLocal?: (signal: AbortSignal) => Promise<ToolReceipt | null>
  onVerifyConnector?: (id: string) => Promise<ToolReceipt | "needs_sign_in" | null>
  onGitSignIn?: () => Promise<boolean>
  onCheckGitHub?: GitHubCheck
  unenforceable?: readonly CodevalancheDesktopPluginHarness[]
  row: CodevalancheDesktopPluginsRow
  workspaceId: string | null
  busy: boolean
  onClose: () => void
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  onToggle: (enabled: boolean, scope: "global" | "workspace") => void
  onInstall: () => void
  onRemove: () => void
  onOpenSettings?: () => void
  /** Lane O: sign in (again) to a service that signs in from here. */
  onConnect?: () => void
  /** Lane O: revoke and delete a service's sign-in and its row. */
  onDisconnect?: () => void
  connecting?: boolean
}) {
  const { row } = input
  const entry = row.entry
  const catalog = row.catalog
  const connector = row.connector ?? null
  const note = managedNote(row, input.unenforceable ?? [])
  const [gitLogin, setGitLogin] = useState<"idle" | "pending" | "done" | "failed">("idle")
  const hint = installHint(row)
  const transport = entry?.localCheck ? null : entry ? summarizeCodevalancheDesktopPluginTransport(entry) : catalog?.installUrl ?? null
  // A connected service leaves through Disconnect (revoke, then delete), never a bare Remove that keeps its sign-in.
  const disconnectable = Boolean(entry && connector && input.onDisconnect)
  const removable = entry && !disconnectable ? entry.origin === "user" || entry.origin === "catalog" : false
  const overrideActive = entry?.workspaceOverride !== null && entry?.workspaceOverride !== undefined
  const settingsManaged = row.toggle === "settings-managed"
  const settingsState = settingsStateLabel(row.settingsState)
  // An installed hosted directory server still cannot be signed in to from Codevalanche: the caveat stays after
  // Install instead of vanishing. A service that signs in from here (lane O) shows its sign-in instead.
  const installedHostedNote = entry && catalog?.installKind === "mcp-http" && !connector && catalog.connect?.state !== "token" ? hostedSignInNote(catalog.id) : null
  return (
    <DialogSurface onClose={input.onClose} onEscapeKeyDown={input.onEscapeKeyDown}><aside
      aria-label={row.name}
      data-testid="codevalanche-plugin-details"
      className="cv-surface-enter fixed inset-y-0 end-0 z-50 flex w-full max-w-[calc(var(--cv-u)*400)] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--cv-focus-ring)] flex-col gap-4 overflow-y-auto border-s border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-4 shadow-[var(--cv-elevation-overlay)]"
    >
      <div className="flex items-start gap-3">
        <CodevalancheDesktopPluginIcon iconId={row.iconId} />
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold text-[var(--cv-fg)] [overflow-wrap:anywhere]">{row.name}</h3>
          <p className="text-xs text-[var(--cv-fg-secondary)]">{kindLabel(row.kind)} · {row.sourceLabel}</p>
        </div>
        <Button type="button" variant="ghost" size="icon-sm" onClick={input.onClose}
          title={settingsT("settings.plugins.details.close")} aria-label={settingsT("settings.plugins.details.close")}>
          <X className="size-[var(--cv-icon)]" aria-hidden="true" />
        </Button>
      </div>
      {row.description ? <p className="text-sm text-[var(--cv-fg-secondary)] [overflow-wrap:anywhere]">{row.description}</p> : null}

      {catalog?.id === "github" && input.onGitSignIn ? (
        <div className="space-y-2 text-sm">
          {gitLogin === "done" ? <p role="status" data-testid="git-signed-in">{settingsT("settings.plugins.access.gitDone")}</p> :
            gitLogin === "pending" ? <p role="status">{settingsT("settings.plugins.connector.inProgress", { name: "GitHub" })}</p> :
            <Button type="button" size="sm" variant="outline" data-testid="git-sign-in" onClick={async () => {
              setGitLogin("pending")
              try { setGitLogin(await input.onGitSignIn?.() ? "done" : "failed") }
              catch { setGitLogin("failed") }
            }}>{settingsT("settings.plugins.access.gitLogin")} <ExternalLink className="size-[var(--cv-icon)]" aria-hidden="true"/></Button>}
          {gitLogin === "failed" ? <p role="alert">{settingsT("settings.plugins.connector.error.failed",{ name: "GitHub" })}</p> : null}
        </div>
      ) : null}
      {entry?.kind === "mcp" ? (
        <McpEvidence busy={input.busy} entry={entry} row={row} launch={input.launch} workspaceId={input.workspaceId}
          workspaceName={input.workspaceName} onRefresh={input.onRefresh} loadError={input.loadError}
          onVerify={input.onVerifyConnector} onVerifyLocal={input.onVerifyLocal}
          account={connector ? connectorStatusText(connector) : null}
          connect={connector && input.onConnect && !input.busy && !input.connecting ? (
            <Button type="button" size="sm" onClick={input.onConnect} data-testid="codevalanche-plugin-details-connect">
              {connector.state === "connected" ? settingsT("settings.plugins.connector.signInAgain") : connectorActionLabel(row, false)}
            </Button>
          ) : null}/>
      ) : null}
      {row.kind === "plugin" ? (
        <PluginAccessPreview installedIn={entry ? harnessNames(entry.harnesses) : null} installKind={catalog?.installKind} />
      ) : null}

      {entry && entry.projectInScope !== false && row.toggle !== "not-installed" ? (
        <div className="space-y-3 border-t border-[var(--cv-border-subtle)] pt-4">
          {settingsManaged ? (
            // D2: a built-in is switched on its own page. What is shown here is
            // read from that page's setting, never the registry's constant.
            settingsState ? (
              <p className="text-sm text-[var(--cv-fg)]" data-testid="codevalanche-plugin-details-settings-state">{settingsState}</p>
            ) : null
          ) : (
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-[var(--cv-fg)]">{settingsT("settings.plugins.details.enabled")}</span>
              {row.toggle === "editable" ? (
                <Switch
                  checked={entry.enabled}
                  disabled={input.busy}
                  aria-label={settingsT("settings.plugins.toggleAria", { name: row.name })}
                  onCheckedChange={(checked) => input.onToggle(checked, "global")}
                  data-testid="codevalanche-plugin-details-toggle"
                />
              ) : (
                <span className="text-sm text-[var(--cv-fg-secondary)]" data-testid="codevalanche-plugin-details-state">
                  {settingsT(entry.enabled ? "settings.plugins.state.on" : "settings.plugins.state.off")}
                </span>
              )}
            </div>
          )}
          {input.workspaceId && row.toggle === "editable" ? (
            // D5: "In this workspace", not "Only in this workspace" — it never
            // restricted the server to one workspace; it sets its state here.
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <span className="block text-sm text-[var(--cv-fg)]">{settingsT("settings.plugins.details.inThisWorkspace")}</span>
                <Switch
                  checked={entry.effectiveEnabled}
                  disabled={input.busy}
                  aria-label={settingsT("settings.plugins.details.inThisWorkspace")}
                  onCheckedChange={(checked) => input.onToggle(checked, "workspace")}
                  data-testid="codevalanche-plugin-details-workspace-toggle"
                  data-override-active={overrideActive ? "true" : "false"}
                />
              </div>
              {overrideActive ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.details.setForThisWorkspace")}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-auto max-w-full whitespace-normal px-1 text-[var(--cv-accent)]"
                    disabled={input.busy}
                    // Sending the everywhere value at workspace scope drops the
                    // override (the registry keeps no redundant one).
                    onClick={() => input.onToggle(entry.enabled, "workspace")}
                    data-testid="codevalanche-plugin-details-follow-everywhere"
                  >
                    {settingsT("settings.plugins.details.useEverywhereSetting")}
                  </Button>
                </div>
              ) : (
                <span className="block text-xs text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.details.followsEverywhere")}</span>
              )}
            </div>
          ) : null}
          {note ? <p className="text-xs text-[var(--cv-fg-muted)]">{note}</p> : null}
          {installedHostedNote ? <p className="text-xs text-[var(--cv-fg-muted)]">{installedHostedNote}</p> : null}
          {settingsManaged && input.onOpenSettings ? (
            <Button type="button" size="sm" variant="outline" onClick={input.onOpenSettings} data-testid="codevalanche-plugin-details-open-settings">
              {row.settingsSection === "browser"
                ? settingsT("settings.plugins.openBrowserSettings")
                : settingsT("settings.plugins.openComputerUseSettings")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {catalog?.id === "github" && catalog.connect?.state === "token" && input.onCheckGitHub
        && (!entry || (entry.origin === "catalog" && row.effectiveEnabled && entry.mcp?.type === "http" && entry.mcp.headerNames?.includes("Authorization"))) ?
        <GitHubAccess installed={Boolean(entry)} scoped={Boolean(input.workspaceId)} submit={input.onCheckGitHub}/> : null}
      {row.toggle === "not-installed" && catalog && catalog.connect?.state !== "token" ? (
        <div className="space-y-3 border-t border-[var(--cv-border-subtle)] pt-4">
          {connector ? null : <p className="text-sm text-[var(--cv-fg)]">{availabilityLabel(catalog.availability)}</p>}
          {hint && row.kind !== "plugin" ? <p className="text-xs text-[var(--cv-fg-secondary)]">{hint}</p> : null}
          {connector && input.onConnect ? (
            <Button
              type="button"
              size="sm"
              disabled={input.busy || Boolean(input.connecting)}
              onClick={input.onConnect}
              data-testid="codevalanche-plugin-details-connect"
            >
              {connectorActionLabel(row, Boolean(input.connecting))}
            </Button>
          ) : row.kind === "plugin" && row.installReview && !connector && !input.busy &&
            (catalog.installKind === "claude-plugin" || catalog.installKind === "codex-plugin") &&
            catalog.availability !== "not_available_on_windows" ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={input.onClose}>{settingsT("common.cancel")}</Button>
              <Button type="button" size="sm" data-testid="plugin-review-install" onClick={() => row.installReview?.confirm(input.onInstall)}>
                {settingsT("settings.plugins.install")}
              </Button>
            </div>
          ) : !connector && catalog.installKind === "mcp-http"
            && catalog.availability !== "not_available_on_windows" ? (
            <Button type="button" size="sm" disabled={input.busy} onClick={input.onInstall}>
              {settingsT("settings.plugins.install")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <dl className="space-y-2 text-xs empty:hidden">
        {entry?.kind === "builtin" ? (
          <div>
            <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.details.harnesses")}</dt>
            <dd className="text-[var(--cv-fg)]">{harnessNames(entry.harnesses)}</dd>
          </div>
        ) : null}
        {entry?.projectPath ? (
          <div data-testid="codevalanche-plugin-details-project">
            <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.details.project")}</dt>
            <dd className="break-all text-[var(--cv-fg)]">{entry.projectPath}</dd>
          </div>
        ) : null}
        {transport ? (
          <div>
            <dt className="text-[var(--cv-fg-muted)]">{entry?.mcp ? settingsT("settings.plugins.details.transport") : settingsT("settings.plugins.details.path")}</dt>
            <dd className="break-all text-[var(--cv-fg)]">{transport}</dd>
          </div>
        ) : null}
        {entry && entry.builtinToolNames.length > 0 ? (
          <div>
            <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.plugins.details.tools")}</dt>
            <dd className="text-[var(--cv-fg)]">{entry.builtinToolNames.join(", ")}</dd>
          </div>
        ) : null}
        {catalog && catalog.sources.length > 0 ? (
          <div>
            <dt className="text-[var(--cv-fg-muted)]">
              {settingsT("settings.plugins.details.verified", { date: catalog.verifiedAt })}
            </dt>
            <dd className="space-y-1">
              {catalog.sources.map((source) => (
                <a key={source} href={source} target="_blank" rel="noreferrer" className="ui-hover-surface flex items-center gap-1 break-all rounded-[var(--cv-radius-control)] text-[var(--cv-accent)] underline underline-offset-2 [--cv-hover-surface-ink:var(--cv-accent)]">
                  <ExternalLink className="size-[var(--cv-icon)] shrink-0" aria-hidden="true" />
                  {source}
                </a>
              ))}
            </dd>
          </div>
        ) : null}
      </dl>

      {removable ? (
        <Button type="button" size="sm" variant="destructive" disabled={input.busy} onClick={input.onRemove} className="self-start" data-testid="codevalanche-plugin-details-remove">
          {settingsT("settings.plugins.details.remove")}
        </Button>
      ) : null}
      {disconnectable ? (
        <Button type="button" size="sm" variant="destructive" disabled={input.busy} onClick={input.onDisconnect} className="self-start" data-testid="codevalanche-plugin-details-disconnect">
          {settingsT("common.disconnect")}
        </Button>
      ) : null}
    </aside></DialogSurface>
  )
}
