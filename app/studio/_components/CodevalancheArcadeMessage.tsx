"use client"

import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import type { CodevalancheStudioConversationReadModelTurn as Turn } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection"
import { Transcript, type TranscriptGame } from "./codevalancheArcadeTranscriptContext.ts"
import { textDirection } from "@/lib/localization/arcade/language.ts"
import { isCodevalancheUiLocaleTag } from "@/lib/localization/codevalancheLocaleCatalog.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CraftedGame } from "@/components/arcade/workshop/engine.ts"
import { useArcadeEntry, type ArcadeMessage as ArcadeMessageRequest } from "./codevalancheArcadeEntry.ts"
import { CodevalancheStudioResultCard } from "./CodevalancheStudioResultCard"

type Codec = {
  makePrompt: typeof import("@/components/arcade/workshop/collection.ts").makePrompt
  parseAnyGame: typeof import("@/components/arcade/workshop/engine.ts").parseAnyGame
  GameCover: typeof import("@/components/arcade/workshop/GameCover.tsx").GameCover
}
// Share only the lazy code. Transcript data never leaves its React subtree.
let ready: Codec | undefined
let loading: Promise<Codec> | undefined
function loadCodec() {
  return loading ??= Promise.all([
    import("@/components/arcade/workshop/collection.ts"),
    import("@/components/arcade/workshop/engine.ts"),
    import("@/components/arcade/workshop/GameCover.tsx"),
  ]).then(([{ makePrompt }, { parseAnyGame }, { GameCover }]) =>
    ready = { makePrompt, parseAnyGame, GameCover }
  ).catch(error => { loading = undefined; throw error })
}

type GameCardRequest = { body: string; marker: string }
type GameCardCandidate = { request: GameCardRequest; answer?: string; live?: boolean }
const markerPattern = /^ARCADE_BUILD_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const prefix = "ARCADE_BUILD_"

function requestMarker(body: string) {
  if (body.length > 12288 || !body.startsWith('IDEA "')) return
  const marker = body.slice(body.lastIndexOf("\n") + 1)
  if (markerPattern.test(marker) && body.indexOf(prefix) === body.length - marker.length) return marker
}

// Desktop journal entries can outlive the status snapshot. A null verdict
// alone is not evidence that an arbitrary message is a completed answer.
function neutralDesktopRow(turn: Turn, conversation: string) {
  const entry = turn.serverEntry
  const run = turn.runId
  // Studio may attach the just-finished local answer to its persisted row
  // by message id or run id. Either join alone is insufficient for replay.
  const local = turn.localEntry
  if (local) {
    if (turn.role !== "assistant" || local.role !== "assistant" || local.status !== "done" ||
        !local.id.trim() || local.id !== turn.localEntryId || local.runId !== run || local.body !== turn.body ||
        local.errorMessage || local.assistantTechnicalStatus || local.steerSegments?.length || local.steerSegmentLead) return false
  } else if (turn.localEntryId != null) return false
  return turn.source === "server" && turn.liveStatus === null && turn.terminalVerdict === null &&
    !turn.steerSegment && !!run && run.trim() === run &&
    turn.id === "message:desktop-run-" + turn.role + ":" + run &&
    turn.serverEntryId === turn.id && entry?.id === turn.id && entry.body === turn.body &&
    entry.kind === (turn.role === "user" ? "user" : "agent") && entry.status === "neutral" &&
    entry.relatedId === run && entry.origin?.taskId === conversation
}

// Only the visible turns of this workspace/conversation can supply a match.
// Never parse the growing answer. A partial marker can only show a placeholder.
function candidates(turns: readonly Turn[], conversation: string) {
  const rows = new Map<string, GameCardCandidate>()
  const requests = new Set<string>()
  const answers = new Set<string>()
  const duplicates = new Set<string>()
  const byRun = new Map<string, { request: GameCardRequest; user: Turn }>()
  const unsettled = new Set<string>()
  for (const turn of turns) {
    const { id, role, body, runId } = turn
    if (turn.steerSegment ||
        turn.serverEntry?.origin && turn.serverEntry.origin.taskId !== conversation) continue
    const marker = role === "user" ? requestMarker(body) : undefined
    const text = role === "assistant" ? body.trimStart() : ""
    const token = marker ?? (text.startsWith(prefix) ? text.slice(0, prefix.length + 36) : "")
    if (token && markerPattern.test(token)) {
      const seen = role === "user" ? requests : answers
      if (seen.has(token)) duplicates.add(token)
      seen.add(token)
    }
    // At native admission only the assistant may have a run id. Keep the
    // draft folded but exclude it from the table of attributable answers.
    if (!runId?.trim()) {
      if (turn.source === "optimistic" && role === "user") {
        if (marker) rows.set(id, { request: { body, marker } })
      }
      continue
    }
    if (turn.liveStatus || turn.terminalVerdict && turn.terminalVerdict !== "success" ||
        turn.serverEntry && turn.serverEntry.status !== "neutral" && turn.serverEntry.status !== "success" ||
        turn.localEntry?.status === "error" || turn.localEntry?.assistantTechnicalStatus === "failed") unsettled.add(runId)
    if (role === "user" && !turn.liveStatus) {
      byRun.delete(runId)
      if (!marker) continue
      const request = { body, marker }
      byRun.set(runId, { request, user: turn })
      rows.set(id, { request })
    } else if (role === "assistant" && body && body.length <= 4352) {
      const pair = byRun.get(runId)
      if (!pair) continue
      const { request, user } = pair
      if (turn.liveStatus && (request.marker.startsWith(text) || text.startsWith(request.marker))) {
        rows.set(id, { request, answer: body, live: true })
      } else if (!turn.liveStatus && (turn.terminalVerdict === "success" && (!turn.serverEntry || turn.serverEntry.status === "success") ||
          neutralDesktopRow(user, conversation) && neutralDesktopRow(turn, conversation)) &&
          text.startsWith(request.marker) && /^\s/.test(text[request.marker.length] ?? "")) {
        rows.set(id, { request, answer: body })
      }
    }
  }
  if (unsettled.size) for (const turn of turns) {
    const row = rows.get(turn.id)
    if (row?.answer && !row.live && turn.runId && unsettled.has(turn.runId)) rows.delete(turn.id)
  }
  if (duplicates.size) for (const [id, row] of rows) if (duplicates.has(row.request.marker)) rows.delete(id)
  return rows
}

// Each provider instance owns a fresh scope object. Only matching rows reach
// this cache, which releases the index along with that particular render.
const indexes = new WeakMap<object, Map<string, GameCardCandidate>>()

function validate(codec: Codec, prompt: string, marker: string, answer?: string) {
  try {
    const normalized = prompt.replaceAll("\r\n", "\n")
    const lines = normalized.split("\n")
    const idea: unknown = JSON.parse(lines[0].slice(5))
    const locale = /^Write the in-game title in ([a-zA-Z0-9-]+)\./.exec(lines[3])?.[1]
    if (typeof idea !== "string" || !idea.trim() || idea.length > 600 || !isCodevalancheUiLocaleTag(locale)) return null
    const current = lines.find(line => line.startsWith("CURRENT "))
    const previous = current ? { id: "", spec: codec.parseAnyGame(current.slice(8)), best: 0 } : undefined
    const correction = lines.find(line => line.startsWith("CORRECTION "))
    const failure: unknown = correction ? JSON.parse(correction.slice(11)) : undefined
    if (failure !== undefined && (typeof failure !== "string" ||
      !/^Arcade rejected the game\. (size|json|shape|title|rules|colors|board|tiles|unsolved|save|expired|version|Invalid schema or unsolvable board\.)$/.test(failure) &&
      failure !== "A valid game could not start. Return a simpler solvable board preserving the theme.")) return null
    const job = { idea, conversation: "", request: marker, retry: !!failure, started: 0 }
    const version = normalized === codec.makePrompt(job, previous, locale, failure, 1) ? 1
      : normalized === codec.makePrompt(job, previous, locale, failure, 2) ? 2 : null
    if (!version || previous && previous.spec.version !== version) return null
    if (answer === undefined) return { text: idea }
    // Native harnesses may separate the marker and Markdown fence with a
    // blank line, use CRLF, or indent the fence. No prose or second block.
    const normalizedAnswer = answer.trim().replaceAll("\r\n", "\n")
    const firstBreak = normalizedAnswer.indexOf("\n")
    if (firstBreak < 0 || normalizedAnswer.slice(0, firstBreak).trimEnd() !== marker) return null
    const block = normalizedAnswer.slice(firstBreak + 1).trim().split("```")
    if (block.length !== 3 || block[0] || block[2] || !/^(?:arcade\.)?json[ \t]*\n/i.test(block[1])) return null
    const raw = block[1].slice(block[1].indexOf("\n") + 1).trim()
    const game = codec.parseAnyGame(raw)
    if (game.version !== version) return null
    return { text: game.title, game, raw }
  } catch {
    // Includes malformed requests, extra output and unsolvable boards.
    return null
  }
}

// A recognizable envelope without a verified match can still be inspected,
// but has no game title, preview, launch action or download.
function OriginalOnly({ body, children }: { body: string; children: ReactNode }) {
  const { t } = useCodevalancheStudioLocalization()
  const first = body.trimStart().split(/\r?\n/, 1)[0].trimEnd()
  if (!markerPattern.test(first)) return children
  return <details><summary className="w-fit cursor-pointer text-platform-caption">{ARCADE_NAME} · {t("studio.arcade.original")}</summary>{children}</details>
}

export default function ArcadeMessage({ row, body, last, children }: TranscriptGame) {
  const scope = useContext(Transcript)
  if (!scope?.conversationId || !scope.workspaceId || scope.conversationId !== row.conversationId ||
      scope.workspaceId !== row.workspaceId || row.messageBody !== undefined && row.messageBody !== body) return children
  let rows = indexes.get(scope)
  if (!rows) {
    rows = candidates(scope.turns, scope.conversationId)
    indexes.set(scope, rows)
  }
  const item = rows.get(row.id)
  // Studio can show the pending prompt just before it receives a run id.
  // Never correlate an answer or offer actions through that temporary row.
  const pending = row.role === "user" && row.id === "pending-agent-prompt" && !item
  const marker = pending ? requestMarker(body) : item?.request.marker
  if (!marker || !pending && (row.role === "user" ? item?.answer !== undefined || item?.request.body !== body : item?.answer !== body)) {
    if (row.isStreaming && row.role === "assistant") {
      return <details><summary>{ARCADE_NAME} …</summary>{children}</details>
    }
    return row.role === "assistant" ? <OriginalOnly body={body}>{children}</OriginalOnly> : children
  }
  return <ArcadeCard key={JSON.stringify([row.workspaceId, row.conversationId, row.id, marker])}
    prompt={item?.request.body ?? body} marker={marker} body={body} locale={scope.locale} last={last}
    answer={row.role === "assistant"} live={!!(row.isStreaming || item?.live)}
    agentConversationId={JSON.stringify([row.workspaceId, row.conversationId])}>{children}</ArcadeCard>
}

function ArcadeCard({ prompt, body, locale, marker, answer, live, last, agentConversationId, children }: {
  prompt: string; body: string; locale: string; marker: string; answer: boolean; live: boolean; last: boolean
  agentConversationId: string; children: ReactNode
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [codec, setCodec] = useState<Codec | null | undefined>(() => ready)
  useEffect(() => {
    if (codec !== undefined || live) return
    let current = true
    void loadCodec().then(value => { if (current) setCodec(value) }, () => { if (current) setCodec(null) })
    return () => { current = false }
  }, [codec, live])
  const finalBody = answer && !live ? body : undefined
  const parsed = useMemo(() => codec && !live ? validate(codec, prompt, marker, finalBody) : null,
    [codec, live, prompt, marker, finalBody])
  if (codec && !live && !parsed) return answer ? <OriginalOnly body={body}>{children}</OriginalOnly> : children
  if (!last) return null
  const game = parsed?.game
  const original = <details className="mt-1 text-platform-caption text-[var(--cv-fg-secondary)]">
    <summary className="w-fit cursor-pointer hover:text-[var(--cv-fg)]">{t("studio.arcade.original")}</summary>
    {live ? children : <pre dir="ltr" data-testid="arcade-message-original" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--cv-fg)]">{body}</pre>}
  </details>
  if (game && parsed.raw && codec) return <div data-testid="arcade-message-result" lang={locale} dir={textDirection(locale)}>
    <GameCard game={game} GameCover={codec.GameCover} message={{ agentConversationId, generatedRequestId: marker, generatedLevel: parsed.raw }} />
    {original}
  </div>
  return <div data-testid={parsed ? "arcade-message-request" : "arcade-message-pending"}
    lang={locale} dir={textDirection(locale)}
    className={"w-fit max-w-full rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-[var(--cv-fg)]" + (answer ? "" : " ms-auto")}>
    <div className="min-w-0" aria-busy={live || codec === undefined}>
      <div className="text-platform-caption text-[var(--cv-fg-secondary)]">
        {ARCADE_NAME}{parsed ? " · " + t("studio.arcade.request") : codec === null ? "" : " …"}
      </div>
      {parsed && <div dir="auto" className="line-clamp-2 max-w-sm font-medium [overflow-wrap:anywhere]">{parsed.text}</div>}
    </div>
    {original}
  </div>
}

function GameCard({ game, GameCover, message }: { game: CraftedGame; GameCover: Codec["GameCover"]; message: Omit<ArcadeMessageRequest, "edit"> }) {
  const { t } = useCodevalancheStudioLocalization()
  const play = useArcadeEntry()?.play
  return <CodevalancheStudioResultCard testId="arcade-message" picture={<GameCover game={game} />} title={game.title}
    detail={game.version === 2 ? t("studio.arcade.campaign") : t("studio.arcade.oneBoard", { count: game.turns })}
    openLabel={t("studio.arcade.play")} onOpen={() => play?.(message)}
    changeLabel={t("studio.arcade.change")} onChange={play && (() => play({ ...message, edit: true }))} />
}
