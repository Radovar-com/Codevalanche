"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { supabaseReconnectCopy } from "@/lib/localization/codevalancheSupabaseReconnectCopy.ts"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles.ts"
import { connectDesktopService } from "../../../../lib/client-runtime/codevalancheConnectorWait.ts"
import { openCodevalancheDesktopConnectorSignInPage } from "./codevalancheDesktopPluginsSectionModel.ts"
import type { z } from "zod"
import { isRecord } from "@/lib/isRecord.ts"
import { InlineError } from "@/components/ui/screen-states"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { savedResult, SupabaseSettingsPage } from "../../../../lib/generated/contracts/workspace-routes/supabase-result-view.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"
type Snapshot = Omit<z.infer<typeof SupabaseSettingsPage>, "ok" | "error">
const ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/supabase")
const CONNECTORS = codevalancheRoutePath("/api/codevalanche-desktop/connectors")
async function request(url: string, body?: unknown, signal?: AbortSignal) {
  const response = await requestCodevalancheRoute(url, {
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    signal,
    cache: "no-store",
  })
  const value: unknown = await response.json()
  if (!response.ok || !isRecord(value) || value.ok !== true) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.supabaseRequestFailed, "")
  return value
}
export function CodevalancheSupabaseSection({ workspaceId, reconnect }: {
  workspaceId: string | null
  reconnect?: { target: string; link?: string; change: boolean; close: (connected: boolean) => void }
}) {
  const { resolution } = useCodevalancheLocalization()
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [full, setFull] = useState<string | null>(null),
    [pending, setPending] = useState<string | null>(null)
  const generation = useRef(0),
    active = useRef<symbol | null>(null),
    signIn = useRef<AbortController | null>(null)
  const reviewedBinding = useRef<string | null>(null)
  const workspaceRef = useRef(workspaceId)
  const reconnectOnly = !!reconnect
  workspaceRef.current = workspaceId
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const current = ++generation.current
      const value = SupabaseSettingsPage.parse(await request(
        ROUTE + (workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""),
        undefined,
        signal,
      ))
      if (current === generation.current && workspaceRef.current === workspaceId) {
        if (!reconnectOnly) {
          setSnapshot(value)
          setError(Boolean(value.error))
          return true
        }
        // A stored session alone says nothing about access to this folder's project.
        const { binding } = value
        const identity = JSON.stringify([binding?.project?.id,binding?.project?.name,binding?.revision,binding?.allowChanges])
        reviewedBinding.current ??= identity
        const verified = !!binding?.revision && reviewedBinding.current === identity && value.available === true
          && (!value.error || (value.state === "needs_sign_in" && value.error === "supabase_sign_in_again"))
          && (value.state === "connected" ? value.projects.some(project =>
            project.id === binding.project.id && project.name === binding.project.name)
            : value.state === "needs_sign_in" || value.state === "disconnected")
        setSnapshot({available:value.available,state:value.state,binding,projects:[],results:[]})
        setError(!verified && value.available !== false)
        return verified ? value.state : null
      }
    },
    [workspaceId, reconnectOnly],
  )
  useEffect(() => {
    const controller = new AbortController()
    active.current = null
    reviewedBinding.current = null
    setBusy(false)
    setSnapshot(null)
    setFull(null)
    setError(false)
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => {
      controller.abort()
      generation.current++
      active.current = null
      signIn.current?.abort()
      signIn.current = null
      setPending(null)
    }
  }, [refresh])
  const run = async (action: (isCurrent: () => boolean) => Promise<void | false>) => {
    if (active.current) return
    const id = Symbol()
    const scope = workspaceId
    active.current = id
    const isCurrent = () => workspaceRef.current === scope && active.current === id
    setBusy(true)
    setError(false)
    try {
      if (await action(isCurrent) === false) return
      if (isCurrent()) {
        const state = await refresh()
        if (isCurrent() && (!reconnectOnly || state === "connected")) window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
      }
    } catch {
      if (isCurrent()) setError(true)
    } finally {
      if (active.current === id) {
        active.current = null
        setBusy(false)
      }
    }
  }
  const connect = () =>
    run(async (isCurrent) => {
      const controller = new AbortController()
      signIn.current = controller
      try {
        if (reconnectOnly) {
          const state = await refresh(controller.signal)
          if (!isCurrent() || !state || state === "connected") return false
        }
        const result = await connectDesktopService({
          connectorId: "supabase",
          signal: controller.signal,
          onPending: id => { if (isCurrent()) setPending(id) },
          open: url => openCodevalancheDesktopConnectorSignInPage(url, globalThis),
          post: async (body, signal) => {
            const response = await requestCodevalancheRoute(CONNECTORS, {
              method: "POST", cache: "no-store", signal,
              headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
            })
            const reply: unknown = await response.json().catch(() => null)
            const payload = isRecord(reply) ? reply : {}
            return { ok: response.ok && payload.ok === true, payload, status: response.status, retryAfter: response.headers?.get("retry-after") }
          },
        })
        if (!isCurrent() || result.state === "connected" || result.state === "cancelled") return
        const code = result.state === "browserFailed" ? CODEVALANCHE_SETTINGS_ERROR_CODE.supabaseSignInOpenFailed
          : result.state === "expired" ? CODEVALANCHE_SETTINGS_ERROR_CODE.supabaseSignInTimedOut
          : CODEVALANCHE_SETTINGS_ERROR_CODE.supabaseSignInFailed
        throw new CodevalancheSettingsError(code, "")
      } finally {
        if (signIn.current === controller) signIn.current = null
        if (isCurrent()) setPending(null)
      }
    })
  const connected = snapshot?.state === "connected"
  // The journal only describes a failed operation. Authority and the current
  // folder binding still come from Settings. Never replay, bind or toggle here.
  if (reconnect) {
    const copy = supabaseReconnectCopy(resolution.resolvedLocale)
    const binding = snapshot?.binding
    const matches = !!workspaceId && binding?.project?.name === reconnect.target
      && !!binding.project.id && (!reconnect.link || reconnect.link === `https://supabase.com/dashboard/project/${binding.project.id}/editor`)
      && typeof binding.allowChanges === "boolean" && (!reconnect.change || binding.allowChanges)
    const canConnect = matches && snapshot?.available === true && !busy && !error
      && (snapshot.state === "needs_sign_in" || snapshot.state === "disconnected")
    const close = () => {
      active.current = null
      generation.current++
      signIn.current?.abort()
      reconnect.close(connected && snapshot.available === true && !busy && !error && matches)
    }
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle><bdi>Supabase</bdi> · {reconnect.change ? copy.change : copy.read}</DialogTitle>
          <DialogDescription>{copy.scope}</DialogDescription>
        </DialogHeader>
        <p className="break-words font-medium"><bdi>{reconnect.target}</bdi></p>
        {matches ? <p>{t(binding.allowChanges ? "settings.supabase.changeHint" : "settings.supabase.readOnly")}</p> : null}
        {error || (snapshot && !matches) ? <InlineError>{t("settings.supabase.error")}</InlineError>
          : !snapshot ? <p role="status">{t("common.loading")}</p>
          : !snapshot.available ? <InlineError>{t("settings.supabase.unavailable")}</InlineError>
          : busy ? <p role="status">{t("settings.plugins.connector.waiting")}</p>
          : connected ? <p role="status">{t("settings.plugins.connector.status.connected")}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={close}>
            {busy ? t("common.cancel") : studioT(canConnect ? "studio.remaining.deny" : "studio.core.close")}
          </Button>
          {canConnect ? <Button data-testid="supabase-connect" onClick={() => void connect()}>
            {t("settings.plugins.connector.signInAgain")}
          </Button> : null}
        </div>
      </DialogContent>
    </Dialog>
  }
  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid="supabase-settings" aria-busy={busy}>
      <div className={SETTINGS_CARD_CLASS}>
        <div className="flex items-center justify-between gap-4 p-4">
          <div className="min-w-0">
            <p className={SETTINGS_ROW_LABEL_CLASS}>Supabase</p>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
              {t(snapshot && !snapshot.available ? "settings.supabase.unavailable" : "settings.supabase.benefit")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            {!busy && snapshot?.available && !connected && snapshot.state !== "needs_sign_in" ? (
              <span role="status" className="text-platform-caption text-[var(--cv-fg-secondary)]">{t("settings.navigation.notConnected")}</span>
            ) : null}
            {pending ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => signIn.current?.abort()}
              >
                {t("common.cancel")}
              </Button>
            ) : null}
            {!busy && snapshot?.available ? (
              <Button
                size="sm"
                data-testid={connected ? "supabase-disconnect" : "supabase-connect"}
                variant="outline"
                onClick={() =>
                  void (connected
                    ? run(async (isCurrent) => {
                        await request(CONNECTORS, { action: "disconnect", connectorId: "supabase" })
                        if (isCurrent()) setFull(null)
                      })
                    : connect())
                }
              >
                {t(
                  connected
                    ? "common.disconnect"
                    : snapshot.state === "needs_sign_in"
                      ? "settings.plugins.connector.signInAgain"
                      : "settings.plugins.connector.connect",
                )}
              </Button>
            ) : null}
            {!busy && snapshot?.available && snapshot.state === "needs_sign_in" ? (
              <Button
                size="sm"
                data-testid="supabase-disconnect"
                variant="outline"
                onClick={() =>
                  void run(async (isCurrent) => {
                    await request(CONNECTORS, { action: "disconnect", connectorId: "supabase" })
                    if (isCurrent()) setFull(null)
                  })
                }
              >
                {t("common.disconnect")}
              </Button>
            ) : null}
          </div>
        </div>
        {connected && !workspaceId ? (
          <p className="border-t border-[var(--cv-border-subtle)] p-4 text-platform-caption">
            {t("settings.supabase.noFolder")}
          </p>
        ) : null}
        {connected && workspaceId ? (
          <>
            <div className="flex items-center justify-between gap-4 border-t border-[var(--cv-border-subtle)] p-4">
              <p className={SETTINGS_ROW_LABEL_CLASS}>{t("settings.supabase.project")}</p>
              {!busy && snapshot.projects.length ? (
                <Select
                  value={snapshot.binding?.project.id ?? ""}
                  onValueChange={(projectId) =>
                    void run(async (isCurrent) => {
                      await request(ROUTE, { action: "select", workspaceId, projectId })
                      if (isCurrent()) setFull(null)
                    })
                  }
                >
                  <SelectTrigger
                    aria-label={t("settings.supabase.project")}
                    data-testid="supabase-project"
                    className="max-w-[calc(var(--cv-u)*256)]"
                  >
                    <SelectValue placeholder={t("settings.supabase.choose")} />
                  </SelectTrigger>
                  <SelectContent>
                    {snapshot.projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : !busy ? (
                <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("settings.supabase.noProjects")}</p>
              ) : null}
            </div>
            {snapshot.binding ? (
              <div className="flex items-center justify-between gap-4 border-t border-[var(--cv-border-subtle)] p-4">
                <div>
                  <p className={SETTINGS_ROW_LABEL_CLASS}>{t("settings.supabase.changes")}</p>
                  <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
                    {t(snapshot.binding.allowChanges ? "settings.supabase.changeHint" : "settings.supabase.readOnly")}
                  </p>
                </div>
                {!busy ? (
                  <Switch
                    checked={snapshot.binding.allowChanges}
                    aria-label={t("settings.supabase.changes")}
                    onCheckedChange={(allowChanges) =>
                      void run(async () => {
                        await request(ROUTE, { action: "changes", workspaceId, allowChanges })
                      })
                    }
                  />
                ) : null}
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-4 border-t border-[var(--cv-border-subtle)] p-4">
              <p className={SETTINGS_ROW_LABEL_CLASS}>{t("settings.supabase.results")}</p>
              {!busy ? (
                <div className="flex gap-2">
                  <Button
                    data-testid="supabase-refresh"
                    variant="outline"
                    onClick={() => void run(async () => undefined)}
                  >
                    {t("common.refresh")}
                  </Button>
                  {snapshot.results.length ? (
                    <Button
                      data-testid="supabase-view-all"
                      variant="outline"
                      onClick={() =>
                        void run(async (isCurrent) => {
                          const value = await request(ROUTE, {
                            action: "result",
                            workspaceId,
                            resultId: snapshot.results.at(-1),
                          })
                          if (isCurrent()) {
                            const result = savedResult.safeParse(value).data
                            if (!result?.ok) throw new CodevalancheSettingsError(CODEVALANCHE_SETTINGS_ERROR_CODE.supabaseRequestFailed, "")
                            setFull(result.text)
                          }
                        })
                      }
                    >
                      {t("settings.supabase.viewAll")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {error ? (
        <InlineError>
          {t("settings.supabase.error")}
        </InlineError>
      ) : null}
      <Dialog
        open={full !== null}
        onOpenChange={(open) => {
          if (!open) setFull(null)
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t("settings.supabase.results")}</DialogTitle>
          </DialogHeader>
          <pre dir="ltr" className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words text-platform-caption">
            {full}
          </pre>
        </DialogContent>
      </Dialog>
    </section>
  )
}
