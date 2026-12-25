"use client"

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { offersCodevalancheDesktopCliInAppSignIn, type CodevalancheDesktopCliId } from "@/lib/desktop/codevalancheDesktopCliQualification"
import type { CodevalancheDesktopRuntimeInventoryCli } from "@/lib/desktop/codevalancheDesktopRuntimeInventory"
import { isCodevalancheDesktopHostCliUpdateProgressEvent, type CodevalancheDesktopHostCliUpdateProgressEvent as Progress } from "@/lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { runCodevalancheDesktopCliInstall, openCodevalancheDesktopZCodeInstallDocs, openCodevalancheDesktopZCodeConnectDocs,
  openCodevalancheDesktopClaudeSetupDocs, recoverCodevalancheDesktopCliUpdateProgress, mergeCodevalancheDesktopCliUpdateProgress,
  requestCodevalancheDesktopCliSignInTerminalCommand, runCodevalancheDesktopNativeCliSignIn } from "./CodevalancheDesktopCliQualificationPanel"
import { isCodevalancheStudioCliSignInTerminalAvailable, requestCodevalancheStudioCliSignInTerminal, watchCodevalancheStudioCliSignIn } from "../../_components/codevalancheStudioCliSignInTerminal"
import { describeAiConnectionCliLine, describeAiConnectionCliUpdateOrigin, describeAiConnectionsCliUpdate, describeAiConnectionCliUpdateCommand } from "./aiConnectionCliLineModel"
import { aiConnectionCliProvider } from "./aiConnectionsCliIdentity"
import { CodevalancheSignInLinkFallback } from "./CodevalancheSignInLinkFallback"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"
import { runCodevalancheDesktopCodexRuntimePackInstall,
  isCodevalancheDesktopCliUpdateActionDisabled } from "./codevalancheDesktopCliMaintenanceActions"

export type AiConnectionsRuntimeCli = Pick<CodevalancheDesktopRuntimeInventoryCli,
  "cliId" | "label" | "state" | "compatibility" | "readiness" | "remediation" | "updateRoute"> & Partial<Pick<CodevalancheDesktopRuntimeInventoryCli,
  "update" | "updateRunnable" | "installableNewer" | "recommendation" | "detectedVersion" | "executablePath" | "signInExecutablePath" | "error">>
export type AiConnectionsRuntimeSetupProps = {
  clis: readonly AiConnectionsRuntimeCli[]; onChanged: () => void | Promise<void>; fetchImpl?: typeof fetch
  /** Account-specific repair uses its own login action, never the primary CLI store. */
  allowPrimarySignIn?: boolean
  /** The last row of the same card ("Update CLIs automatically"), with the rows' own padding. */
  footer?: ReactNode
  /** The first read of the programs is still running: none are known, and none have failed. */
  reading?: boolean
}
type CliSetupOperation = { phase: "pending" | "complete" | "failed" | "restart"; kind: "install" | "update" | "pack" | "docs"; baseline: number; operationId?: string }
// Keeps unknown browser ACKs owned across Settings navigation; native progress remains the proof.
const operations = new Map<CodevalancheDesktopCliId, CliSetupOperation>()
const listeners = new Set<() => void>()
const publish = () => { for (const listener of listeners) listener() }
/** The operation a CLI row or a connection's CLI line started, shared so both show the same "working" and outcome. */
export function readAiConnectionsCliOperation(cliId: string): Readonly<CliSetupOperation> | null { return operations.get(cliId as CodevalancheDesktopCliId) ?? null }
export function subscribeAiConnectionsCliOperations(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener) } }
/**
 * One owner for an install, update or guide a CLI row or a connection's CLI line starts: one at a time per CLI,
 * and an uncertain bridge answer never certifies that it stopped.
 */
export async function runAiConnectionsCliOperation(cliId: string, kind: CliSetupOperation["kind"], baseline: number,
  invoke: () => Promise<{ ok: boolean; error: string | null; pendingRestart?: boolean }>, after: { changed: () => Promise<void>; recover: () => Promise<void> }) {
  const id = cliId as CodevalancheDesktopCliId
  if (operations.get(id)?.phase === "pending" || operations.get(id)?.phase === "restart") return
  const operation: CliSetupOperation = { phase: "pending", kind, baseline }
  operations.set(id, operation); publish()
  try {
    const result = await invoke()
    if (operations.get(id) !== operation || operation.phase !== "pending") return
    if (result.ok) {
      operation.phase = result.pendingRestart ? "restart" : "complete"; publish()
      if (kind !== "docs") await after.changed()
    } else if (kind === "docs" || kind === "pack") {
      operation.phase = "failed"; publish()
      // A pack has no progress to wait for: after a lost answer the version on screen is read again, and the engine refuses a second install while one runs.
      if (result.error === "codex_runtime_pack_install_failed") await after.changed()
    } else await after.recover() // An uncertain bridge ACK never certifies an install stopped.
  } catch {
    // No raw failure output and no synthetic completion or cancellation; only what has no progress to wait for ends here.
    if (operation.phase === "pending" && (kind === "docs" || kind === "pack")) { operation.phase = "failed"; publish() }
  }
}
type Bridge = { codevalancheDesktop?: {
  openExternal?: unknown; cliUpdates?: { install?: unknown; update?: unknown; getState?: unknown; onProgress?: (callback: (frame: unknown) => void) => () => void }
} }
const CLI_UPDATE_RECOVER_POLL_MS = 15_000
const CONTROL = "min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] min-w-11 h-auto rounded-cv-control whitespace-normal break-words text-platform-body-lg cv-ai-type-caption"
const COPY = "text-platform-body-lg cv-ai-type-caption text-[var(--cv-fg-muted)] break-words"
const states = { ready: "settings.cli.state.ready", installed: "settings.cli.state.installed", auth_required: "settings.cli.state.authRequired",
  missing: "settings.cli.state.missing", unsupported: "settings.cli.state.unsupported", error: "settings.cli.state.error", blocked: "settings.cli.state.blocked" } as const
const working = (progress?: Pick<Progress, "phase">) => progress && ["validating", "updating", "rechecking"].includes(progress.phase)

/** The existing runtime owners, presented as flat repair rows beside configured connections. */
export function AiConnectionsRuntimeSetup({ clis, onChanged, fetchImpl, allowPrimarySignIn = true, footer, reading = false }: AiConnectionsRuntimeSetupProps) {
  const [progress, setProgress] = useState<Partial<Record<CodevalancheDesktopCliId, Progress>>>({})
  const [recovered, setRecovered] = useState(false), [checking, setChecking] = useState(false)
  const [signingIn, setSigningIn] = useState<string | null>(null)
  const [signInNotice, setSignInNotice] = useState<{ cliId: string; failed: boolean; error: string | null; authUrl?: string | null } | null>(null)
  const [, rerender] = useState(0)
  const progressRef = useRef(progress), changedRef = useRef(onChanged), checkingRef = useRef(false)
  progressRef.current = progress; changedRef.current = onChanged
  const changed = useCallback(async () => { try { await changedRef.current() } catch { /* Refresh remains available. */ } }, [])
  const receive = useCallback((frame: unknown) => {
    if (!isCodevalancheDesktopHostCliUpdateProgressEvent(frame)) return
    setProgress(current => mergeCodevalancheDesktopCliUpdateProgress(current, frame) as typeof current)
    const operation = operations.get(frame.cliId)
    if (!operation || operation.phase !== "pending" || operation.kind === "pack" || frame.sequence <= operation.baseline) return
    operation.operationId ??= frame.operationId
    if (operation.operationId !== frame.operationId || working(frame)) return
    operation.phase = frame.phase === "failed" ? "failed" : frame.pendingRestart ? "restart" : "complete"
    publish(); void changed()
  }, [changed])
  const recover = useCallback(async () => {
    const snapshot = await recoverCodevalancheDesktopCliUpdateProgress()
    if (snapshot.ok) for (const frame of Object.values(snapshot.progress)) if (frame) receive(frame)
    setRecovered(snapshot.ok)
  }, [receive])
  useEffect(() => {
    const listener = () => rerender(value => value + 1)
    listeners.add(listener)
    const unsubscribe = (globalThis as Bridge).codevalancheDesktop?.cliUpdates?.onProgress?.(receive)
    void recover()
    return () => { listeners.delete(listener); unsubscribe?.() }
  }, [receive, recover])
  const active = [...operations.values()].some(operation => operation.phase === "pending") || Object.values(progress).some(working)
  useEffect(() => {
    if (!active) return
    // Ș3: progress arrives as announcements (onProgress); this read only
    // catches one that was missed, every 15 s while the window is in front.
    return startVisibleCompletionScheduledBrowserPoll(recover, CLI_UPDATE_RECOVER_POLL_MS)
  }, [active, recover])
  const bridge = (globalThis as Bridge).codevalancheDesktop
  const canTrack = recovered && typeof bridge?.cliUpdates?.getState === "function"

  async function refresh() {
    if (checkingRef.current) return
    checkingRef.current = true; setChecking(true)
    try { await Promise.all([recover(), changed()]) } finally { checkingRef.current = false; setChecking(false) }
  }
  async function signIn(cli: AiConnectionsRuntimeCli) {
    if (signingIn) return
    const cliId = cli.cliId as "codex" | "claude" | "gemini" | "kimi"
    setSigningIn(cliId); setSignInNotice(null)
    try {
      if ((cliId === "gemini" || cliId === "kimi") && isCodevalancheStudioCliSignInTerminalAvailable()) {
        const terminal = await requestCodevalancheDesktopCliSignInTerminalCommand(cliId, fetchImpl)
        if (!terminal.ok) { setSignInNotice({ cliId, failed: true, error: terminal.error }); return }
        if (terminal.command && requestCodevalancheStudioCliSignInTerminal({ cliId, command: terminal.command,
          fallback: () => { void runCodevalancheDesktopNativeCliSignIn(cliId, fetchImpl).then(outside => { if (outside.ok) watchCodevalancheStudioCliSignIn() }) },
        })) return
      }
      const result = await runCodevalancheDesktopNativeCliSignIn(cliId, fetchImpl)
      setSignInNotice({ cliId, failed: !result.ok, error: result.error, authUrl: result.authUrl ?? null })
      if (result.ok) { watchCodevalancheStudioCliSignIn(); await changed() }
    } finally { setSigningIn(null) }
  }
  const run = (cli: AiConnectionsRuntimeCli, kind: CliSetupOperation["kind"], invoke: () => Promise<{ ok: boolean; error: string | null; pendingRestart?: boolean }>) =>
    runAiConnectionsCliOperation(cli.cliId, kind, progressRef.current[cli.cliId]?.sequence ?? 0, invoke, { changed, recover })
  return <section className={SETTINGS_GROUP_CLASS} data-testid="ai-connections-runtime-setup">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t("settings.cli.installedClis")}</h3>
      {checking ? <span role="status" className={COPY}>{t("common.checking")}</span>
        : <Button type="button" variant="ghost" className={CONTROL} data-testid="ai-runtime-refresh" onClick={() => void refresh()}>{t("settings.cli.harness.check")}</Button>}
    </header>
    {!clis.length ? <p role="status" className={COPY}>{t(reading ? "common.checking" : "settings.aiConnections.operationFailed")}</p> : null}
    <ul className={SETTINGS_CARD_CLASS + " divide-y divide-[var(--cv-border-subtle)]"}>
      {clis.map(cli => {
        const operation = operations.get(cli.cliId), native = progress[cli.cliId]
        const busy = operation?.phase === "pending" || working(native)
        const restart = operation?.phase === "restart" || native?.phase === "complete" && native.pendingRestart
        const free = !busy && !restart && !isCodevalancheDesktopCliUpdateActionDisabled(native, canTrack, cli.updateRoute.kind)
        const { update, pack } = describeAiConnectionsCliUpdate(cli)
        const install = free && cli.state === "missing" && cli.cliId === "claude" && typeof bridge?.cliUpdates?.install === "function"
        const codexInstall = free && pack && ["missing", "unsupported"].includes(cli.state) && !update
        const canUpdate = free && update && (cli.cliId === "codex" ? pack : typeof bridge?.cliUpdates?.update === "function")
        const docs = !busy && typeof bridge?.openExternal === "function"
        const explanation = cli.state === "blocked" ? t("settings.cli.remediation.blocked", { label: cli.label })
          : cli.state === "error" ? t("settings.cli.remediation.errorNoDetail", { label: cli.label })
            : cli.state === "unsupported" && cli.compatibility.kind === "unsupported" ? t("settings.cli.remediation.unsupported", {
              label: cli.label, detected: cli.compatibility.detectedVersion, requirement: cli.compatibility.requirement, authority: cli.compatibility.authority }) : null
        const status = busy ? t("settings.aiConnections.operationPending") : restart ? t("settings.cli.updateStagedRestartCodevalancheToUseTheBundled")
          : operation?.phase === "failed" || native?.phase === "failed" ? t("settings.aiConnections.operationFailed")
            : operation?.phase === "complete" && operation.kind !== "docs" ? t(operation.kind === "update" ? "settings.cli.updateSucceededNoVersion" : "settings.cli.installSucceededNoVersion", { label: cli.label }) : null
        // Round 2 (owner, 9 Nov 2026, #12): logo · name and "v<version> · Up to date" · its state or its one button, on one row.
        // No folder path on screen; explanations and outcomes follow under the row.
        const line = describeAiConnectionCliLine(cli, { automaticCliUpdates: false })
        const updateOrigin = describeAiConnectionCliUpdateOrigin(cli, update)
        const updateCommand = describeAiConnectionCliUpdateCommand(cli)
        const facts = [cli.detectedVersion ? t("settings.aiConnections.cliVersionShort", { version: cli.detectedVersion }) : null,
          line?.freshness === "up_to_date" ? t("settings.aiConnections.cliUpToDate") : line?.freshness === "update_available" || cli.update?.kind === "update_available" ? t("settings.aiConnections.state.update_available") : null,
          updateOrigin ? t(updateOrigin) : null].filter(Boolean)
        const signInOffered = allowPrimarySignIn && !busy && signingIn !== cli.cliId && offersCodevalancheDesktopCliInAppSignIn({ ...cli, executablePath: cli.executablePath ?? null, signInExecutablePath: cli.signInExecutablePath ?? null })
        const zcodeSteps = docs && cli.cliId === "zcode" && ["missing", "unsupported", "auth_required"].includes(cli.state)
        const claudeGuide = docs && cli.cliId === "claude" && ["unsupported", "error"].includes(cli.state)
        const actions = signInOffered || signingIn === cli.cliId || install || codexInstall || canUpdate || zcodeSteps || claudeGuide
        return <li key={cli.cliId} className="min-w-0 space-y-2 px-4 py-3" data-testid={`ai-runtime-row-${cli.cliId}`}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center" data-testid={`ai-runtime-logo-${cli.cliId}`}><ProviderIcon provider={aiConnectionCliProvider(cli.cliId)} className="h-6 w-6" /></span>
            <span className="min-w-0 flex-1">
              <span className="block break-words text-platform-body-lg cv-ai-type-caption font-medium">{cli.label}</span>
              {facts.length ? <span className={"block " + COPY} data-testid={`ai-runtime-facts-${cli.cliId}`}>{facts.join(" · ")}</span> : null}
            </span>
            <span className="ms-auto flex flex-wrap items-center justify-end gap-2" data-testid={`ai-runtime-end-${cli.cliId}`}>
              {!actions ? <span className={COPY}>{t(states[cli.state])}</span> : null}
              {signInOffered ? <Button variant="outline" className={CONTROL} data-testid={`ai-runtime-sign-in-${cli.cliId}`} onClick={() => void signIn(cli)}>{t("common.signIn")}</Button> : null}
              {signingIn === cli.cliId ? <span role="status" className={COPY}>{t("settings.aiConnections.working")}</span> : null}
              {install ? <Button variant="outline" className={CONTROL} data-testid={`ai-runtime-install-${cli.cliId}`} onClick={() => void run(cli, "install", () => runCodevalancheDesktopCliInstall("claude"))}>{t("settings.cli.installAction", { label: cli.label })}</Button> : null}
              {codexInstall ? <Button variant="outline" className={CONTROL} data-testid="ai-runtime-install-codex" onClick={() => void run(cli, "pack", () => runCodevalancheDesktopCodexRuntimePackInstall(fetchImpl))}>{t("settings.cli.installAction", { label: cli.label })}</Button> : null}
              {canUpdate ? <Button variant="outline" className={CONTROL} data-testid={`ai-runtime-update-${cli.cliId}`} onClick={() => void run(cli, "pack", () =>
              runCodevalancheDesktopCodexRuntimePackInstall(fetchImpl, cli.recommendation?.source === "manifest" ? "manifest" : undefined))}>{t("settings.cli.updateAction", { label: cli.label })}</Button> : null}
              {zcodeSteps ? <Button variant="outline" className={CONTROL} data-testid="ai-runtime-install-zcode" onClick={() => void run(cli, "docs", cli.state === "auth_required" ? openCodevalancheDesktopZCodeConnectDocs : openCodevalancheDesktopZCodeInstallDocs)}>{t(cli.state === "auth_required" ? "settings.cli.openZcodeSignInSteps" : "settings.cli.openZcodeInstallGuide")}</Button> : null}
              {claudeGuide ? <Button variant="outline" className={CONTROL} onClick={() => void run(cli, "docs", openCodevalancheDesktopClaudeSetupDocs)}>{t("settings.common.setupGuide")}</Button> : null}
            </span>
          </div>
          {explanation ? <p className={COPY}>{explanation}</p> : null}
          {updateCommand ? <p className={COPY + " select-text break-all"} data-testid={`ai-runtime-update-command-${cli.cliId}`}>{t("settings.aiConnections.cliUpdateCommand", { command: updateCommand })}</p> : null}
          {status ? <p role="status" className={COPY} data-testid={`ai-runtime-status-${cli.cliId}`}>{status}</p> : null}
          {signInNotice?.cliId === cli.cliId ? <p role="status" className={COPY}>{signInNotice.failed ? t("settings.cli.signInDidNotStart", { label: cli.label })
            // Claude Code and Codex continue in the browser; Gemini and Kimi in a window of their own.
            : cli.cliId === "claude" || cli.cliId === "codex" ? studioT("studio.onboarding.models.signInOpened")
              : t("settings.cli.signInOpenedOutside", { label: cli.label })}</p> : null}
          {signInNotice?.cliId === cli.cliId && !signInNotice.failed ? <CodevalancheSignInLinkFallback url={signInNotice.authUrl ?? null} /> : null}
        </li>
      })}
      {footer ? <li className="min-w-0 px-4 py-3" data-testid="ai-runtime-auto-update">{footer}</li> : null}
    </ul>
  </section>
}
