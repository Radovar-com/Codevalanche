"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { EmptyState } from "@/components/ui/screen-states"
import { formatCodevalancheCalendarDate } from "@/lib/localization/codevalancheDisplayFormat.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { readCodevalancheFigmaLinkInput } from "@/lib/codevalanche/browser/codevalancheFigmaUrl.ts"
import { CodevalancheFigmaLogo } from "./CodevalancheFigmaLogo"
import {
  describeCodevalancheStudioFigmaRecentDay,
  type CodevalancheStudioFigmaConnection,
  type CodevalancheStudioFigmaRecentFile,
} from "./codevalancheStudioFigmaModel"

/** Where an Add Figma request stands; the page never holds a password or token. */
export type CodevalancheStudioFigmaConnectProgress =
  | { readonly state: "idle" }
  | { readonly state: "working" | "authorizing" | "signed_in" }
  | { readonly state: "failed"; readonly message: string }

type FigmaLinkDraft =
  | { readonly kind: "editing"; readonly link: string }
  | { readonly kind: "invalid"; readonly link: string }

/**
 * The Figma tab before a file is open (22 Oct 2026): the connection as one
 * row, a link field, and the Figma files the person opened in this app. The
 * open button works whether or not Figma is connected: the page itself is
 * figma.com in the browser's own profile; only the agent's reading needs the
 * connection.
 */
export function CodevalancheStudioBrowserFigmaStart(input: {
  connection: CodevalancheStudioFigmaConnection
  progress: CodevalancheStudioFigmaConnectProgress
  recentFiles: readonly CodevalancheStudioFigmaRecentFile[]
  onConnect: () => void
  onCancelConnect: () => void
  onRefresh: () => void
  onSignIn?: () => void
  onOpenFile: (url: string) => void
}) {
  const [draft, setDraft] = useState<FigmaLinkDraft>({ kind: "editing", link: "" })
  const { link } = draft
  const invalid = draft.kind === "invalid"

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const figmaLink = readCodevalancheFigmaLinkInput(link)
    if (!figmaLink) {
      setDraft((current) => current.kind === "invalid" ? current : { kind: "invalid", link: current.link })
      return
    }
    setDraft({ kind: "editing", link: "" })
    input.onOpenFile(figmaLink.canonicalUrl)
  }

  return (
    <div data-testid="codevalanche-browser-figma-start" className="min-h-0 flex-1 overflow-auto cv-figma-start py-6">
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-6">
        <div className="flex items-start gap-3">
          <CodevalancheFigmaLogo className="mt-1 h-6 w-6 shrink-0" />
          <div className="min-w-0">
            <h2 className="text-platform-title-sm font-semibold text-[var(--cv-fg)]">{studioT("studio.figma.start.title")}</h2>
            <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.figma.start.body")}</p>
            <Button type="button" size="sm" variant="outline" className="mt-3" data-testid="codevalanche-browser-figma-browse"
              onClick={() => input.onOpenFile("https://www.figma.com/")}>
              {studioT("studio.figma.start.openFigma")}
            </Button>
          </div>
        </div>

        <FigmaConnectionRow
          connection={input.connection}
          progress={input.progress}
          onConnect={input.onConnect}
          onRefresh={input.onRefresh}
          onSignIn={input.onSignIn}
          onCancelConnect={input.onCancelConnect}
        />

        <form onSubmit={handleSubmit} className="flex flex-col gap-2" noValidate>
          <label htmlFor="codevalanche-figma-link" className="text-platform-label font-medium text-[var(--cv-fg-muted)]">
            {studioT("studio.figma.start.linkLabel")}
          </label>
          <div className="flex gap-2">
            <Input
              id="codevalanche-figma-link"
              data-testid="codevalanche-browser-figma-link"
              value={link}
              placeholder="https://www.figma.com/design/…"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? "codevalanche-figma-link-error" : undefined}
              onChange={(event) => setDraft({ kind: "editing", link: event.target.value })}
            />
            <Button type="submit" data-testid="codevalanche-browser-figma-open" className="h-10 shrink-0">
              {studioT("studio.figma.start.open")}
            </Button>
          </div>
          {invalid ? (
            <p id="codevalanche-figma-link-error" role="alert" data-testid="codevalanche-browser-figma-link-error" className="text-platform-caption text-[var(--cv-danger)]">
              {studioT("studio.figma.start.invalidLink")}
            </p>
          ) : null}
        </form>

        <section className="flex flex-col gap-2">
          <h3 className="text-platform-label font-medium text-[var(--cv-fg-muted)]">{studioT("studio.figma.start.recent")}</h3>
          {input.recentFiles.length === 0 ? (
            <EmptyState variant="inline" as="p" testId="codevalanche-browser-figma-recent-empty"
              className="text-platform-caption text-[var(--cv-fg-muted)]" message={studioT("studio.figma.start.recentEmpty")} />
          ) : (
            <ul className="flex flex-col gap-1">
              {input.recentFiles.map((file) => (
                <li key={file.url}>
                  <Button variant="native" size="unstyled"
                    type="button"
                    data-testid="codevalanche-browser-figma-recent-row"
                    onClick={() => input.onOpenFile(file.url)}
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors ui-hover-surface"
                  >
                    <CodevalancheFigmaLogo className="size-[var(--cv-icon)] shrink-0" />
                    <span className="min-w-0 flex-1 truncate text-platform-label text-[var(--cv-fg)]">{file.name}</span>
                    <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{formatRecentDay(file.visitedAt)}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}

function formatRecentDay(visitedAt: string | null): string {
  const day = describeCodevalancheStudioFigmaRecentDay(visitedAt, new Date())
  if (day === null) return ""
  if (day === "today") return studioT("studio.figma.start.today")
  if (day === "yesterday") return studioT("studio.figma.start.yesterday")
  return formatCodevalancheCalendarDate(day)
}

function FigmaConnectionRow(input: {
  connection: CodevalancheStudioFigmaConnection
  progress: CodevalancheStudioFigmaConnectProgress
  onConnect: () => void
  onCancelConnect: () => void
  onRefresh: () => void
  onSignIn?: () => void
}) {
  const authorizing = input.progress.state === "authorizing"
  const working = input.progress.state === "working" || authorizing
  const state = input.connection.state
  const connected = state === "connected" || state === "codex_signed_in"
  const title = working ? studioT(authorizing ? "studio.figma.start.authorizing" : "studio.figma.start.waiting") : ({
    checking: studioT("studio.figma.start.checking"),
    connected: studioT("studio.figma.start.connected"),
    added: studioT("studio.figma.start.added"),
    codex_signed_in: studioT("studio.figma.start.signedIn"),
    not_connected: studioT("studio.figma.start.notConnected"),
    needs_sign_in: studioT("studio.figma.start.signInRequired"),
    failed: studioT("studio.figma.start.serverFailed"),
    unavailable: input.progress.state === "failed" ? input.progress.message : studioT("studio.figma.start.connectFailed"),
  })[state]
  const detail = working || state === "checking" || state === "unavailable" || state === "failed" || state === "codex_signed_in" ? null
    : state === "connected" ? studioT("studio.figma.start.connectedDetail")
    : state === "not_connected" ? studioT("studio.figma.start.notConnectedDetail")
    : studioT("studio.figma.start.addedDetail")
  const problem = state === "unavailable" || state === "failed" || state === "needs_sign_in"
  return (
    <div
      data-testid="codevalanche-browser-figma-connection"
      data-state={working ? "working" : input.connection.state}
      className="grid cv-figma-start-item items-start gap-3 rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-3"
    >
      <span
        aria-hidden
        className={[
          "mt-1.5 size-2 shrink-0 rounded-full",
          connected && !working ? "bg-[var(--cv-success)]" : problem && !working ? "bg-[var(--cv-danger)]" : "bg-[var(--codevalanche-neutral-300)]",
          working || input.connection.state === "checking" ? "animate-pulse" : "",
        ].join(" ")}
      />
      <div className="min-w-0 flex-1">
        <div className="break-words text-platform-label font-medium text-[var(--cv-fg)]" role={problem && !working ? "alert" : "status"}>{title}</div>
        {detail ? (
          <div
            className={["mt-1 text-platform-caption", problem ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"].join(" ")}
          >
            {detail}
          </div>
        ) : null}
      </div>
      {state !== "checking" || working ? <div className="col-span-2 flex flex-wrap items-center gap-2">
        {!working && input.onSignIn && (state === "added" || state === "needs_sign_in" || state === "failed") ? (
          <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 max-w-full whitespace-normal break-words py-1"
            data-testid="codevalanche-browser-figma-codex" onClick={input.onSignIn}>
            {studioT("studio.figma.start.codexLogin")}
          </Button>
        ) : null}
        {working ? (
          <Button variant="ghost" size="sm" type="button" data-testid="codevalanche-browser-figma-connect-cancel" onClick={input.onCancelConnect}>
            {studioT("studio.core.cancel")}
          </Button>
        ) : state !== "not_connected" ? (
          <Button variant="ghost" size="sm" type="button" data-testid="codevalanche-browser-figma-refresh" onClick={input.onRefresh}>
            {studioT(problem ? "studio.core.retry" : "studio.core.refresh")}
          </Button>
        ) : (
          <Button variant="outline" size="sm" type="button" data-testid="codevalanche-browser-figma-connect" onClick={input.onConnect}>
            {studioT("studio.figma.start.connect")}
          </Button>
        )}
      </div> : null}
    </div>
  )
}
