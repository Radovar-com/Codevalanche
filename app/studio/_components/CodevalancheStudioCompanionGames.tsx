"use client"

import { Button } from "@/components/ui/button"

/**
 * Codevalanche Companion — the five games.
 *
 * ONE COMPONENT PER GAME, NO SHARED MUTABLE STATE. Every board lives in its own
 * `useState` and every RULE lives in `lib/companion/games/*`, which is why the
 * rules are tested without a DOM. These components are hands: they read a board,
 * draw it, and hand clicks back to a pure reducer.
 *
 * `onFinish` IS THE ONLY WAY OUT. A finished round reports (outcome, score) to
 * the popover, which is the single place that touches the play record. A game
 * that wrote to settings itself would be five writers racing on one file.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import {
  COMPANION_TIC_TAC_TOE_HUMAN,
  COMPANION_TIC_TAC_TOE_PET,
  applyCompanionTicTacToeMove,
  chooseCompanionTicTacToeMove,
  createCompanionTicTacToeBoard,
  readCompanionTicTacToeOutcome,
  type CompanionTicTacToeBoard,
} from "@/lib/companion/games/companionTicTacToe"
import {
  COMPANION_RPS_THROWS,
  createCompanionRpsState,
  playCompanionRpsRound,
  type CompanionRpsThrow,
} from "@/lib/companion/games/companionRockPaperScissors"
import {
  COMPANION_MEMORY_REVEAL_MS,
  createCompanionMemoryState,
  flipCompanionMemoryCard,
  isCompanionMemoryCardVisible,
  isCompanionMemoryComplete,
  scoreCompanionMemory,
  settleCompanionMemory,
} from "@/lib/companion/games/companionMemoryPairs"
import {
  COMPANION_BUG_GRID,
  createCompanionBugState,
  tapCompanionBugCell,
  tickCompanionBug,
} from "@/lib/companion/games/companionCatchTheBug"
import {
  applyCompanionTileMove,
  createCompanionTileState,
  type CompanionTileDirection,
} from "@/lib/companion/games/companionTileMerge"
import type { CompanionRoundOutcome } from "@/lib/companion/companionScores"

const t = (key: string, values?: Record<string, string | number>) =>
  studioT(key as CodevalancheStudioLocaleKey, values)

export type CompanionGameFinish = {
  readonly outcome: CompanionRoundOutcome
  readonly score?: number
}

export type CompanionGameProps = {
  readonly onFinish: (finish: CompanionGameFinish) => void
  /** True while a run needs the user's eyes. Timed games hold still. */
  readonly paused: boolean
}

/**
 * TWO COMPLETE CLASS STRINGS, NOT A BASE PLUS AN OVERRIDE.
 *
 * Catch-the-bug lights one cell at a time. Appending a second bg- utility to
 * CELL would leave two background-color declarations of equal specificity and
 * let the generated stylesheet's own ordering decide which one wins, which is
 * not a decision this file gets to make. CELL_LIT therefore carries the whole
 * string and the caller picks one or the other.
 *
 * CELL_LIT fills with the brand accent rather than --codevalanche-accent-soft.
 * Soft is a 10% wash of the accent over the surface: measured in Chromium it
 * renders rgb(240, 239, 255) against a --ui-bg-surface-2 of rgb(241, 243, 250)
 * in the light theme, so the square the user is asked to hit would be
 * invisible. The accent fill measures 4.5:1 against its own contrast token.
 */
const CELL_BASE = "flex items-center justify-center rounded-md border border-[var(--ui-border-subtle)] transition-colors aria-disabled:opacity-60"
const CELL = `${CELL_BASE} bg-[var(--ui-bg-surface-2)] text-[var(--ui-text-primary)]`
const CELL_LIT = `${CELL_BASE} bg-[var(--ui-brand-accent)] text-[var(--ui-brand-accent-contrast)]`

/**
 * A PLAYED CELL IS aria-disabled, NEVER disabled, AND THE MOUNTED TEST IS WHY.
 *
 * A board cell disables itself the moment you take it — and a disabled element
 * cannot hold focus, so Chromium hands focus to <body> without even firing
 * focusout. From there the panel stops seeing key events and Escape silently
 * stops closing the thing you are looking at, which is the whole keyboard story
 * for this surface. Marking the cell aria-disabled instead announces exactly the
 * same state, keeps it in the tab order so a keyboard player can still move
 * across the board, and leaves focus inside the panel. The click guard below is
 * what actually refuses the move.
 */
function inert(disabled: boolean) {
  return { "aria-disabled": disabled ? ("true" as const) : undefined }
}
const ACTION = "rounded-md border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] h-[var(--cv-control-md)] px-3 text-xs font-medium text-[var(--ui-text-primary)] hover:bg-[var(--ui-bg-surface-hover)] disabled:opacity-50"

function ResultLine(props: { readonly outcome: CompanionRoundOutcome | null }) {
  if (!props.outcome) return null
  const key =
    props.outcome === "win"
      ? "studio.companion.result.win"
      : props.outcome === "loss"
        ? "studio.companion.result.lose"
        : "studio.companion.result.draw"
  return (
    <p role="status" className="text-xs font-medium text-[var(--ui-text-primary)]">
      {t(key)}
    </p>
  )
}

// ---------------------------------------------------------------------------
// Tic-tac-toe
// ---------------------------------------------------------------------------

export function CompanionTicTacToeGame(props: CompanionGameProps) {
  const [board, setBoard] = useState<CompanionTicTacToeBoard>(createCompanionTicTacToeBoard)
  const [outcome, setOutcome] = useState<CompanionRoundOutcome | null>(null)
  const finished = useRef(false)

  const settle = useCallback((next: CompanionTicTacToeBoard) => {
    const verdict = readCompanionTicTacToeOutcome(next)
    if (verdict.kind === "playing" || finished.current) return
    finished.current = true
    const result: CompanionRoundOutcome =
      verdict.kind === "draw" ? "draw" : verdict.mark === COMPANION_TIC_TAC_TOE_HUMAN ? "win" : "loss"
    setOutcome(result)
    props.onFinish({ outcome: result })
  }, [props])

  function play(index: number) {
    if (finished.current || board[index] !== null) return
    const afterHuman = applyCompanionTicTacToeMove(board, index, COMPANION_TIC_TAC_TOE_HUMAN)
    if (readCompanionTicTacToeOutcome(afterHuman).kind !== "playing") {
      setBoard(afterHuman)
      settle(afterHuman)
      return
    }
    const petMove = chooseCompanionTicTacToeMove({ board: afterHuman })
    const afterPet = petMove === null ? afterHuman : applyCompanionTicTacToeMove(afterHuman, petMove, COMPANION_TIC_TAC_TOE_PET)
    setBoard(afterPet)
    settle(afterPet)
  }

  function restart() {
    finished.current = false
    setOutcome(null)
    setBoard(createCompanionTicTacToeBoard())
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="grid grid-cols-3 gap-1">
        {board.map((cell, index) => (
          <button
            key={index}
            type="button"
            className={`${CELL} h-10 w-10 text-lg font-semibold`}
            aria-label={t("studio.companion.game.tictactoe")}
            {...inert(cell !== null || outcome !== null)}
            onClick={() => play(index)}
          >
            {cell === "x" ? "X" : cell === "o" ? "O" : ""}
          </button>
        ))}
      </div>
      <ResultLine outcome={outcome} />
      <Button variant="native" size="unstyled" type="button" className={ACTION} onClick={restart}>
        {t("studio.companion.playAgain")}
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Rock, paper, scissors
// ---------------------------------------------------------------------------

const RPS_KEYS: Readonly<Record<CompanionRpsThrow, string>> = {
  rock: "studio.companion.rps.rock",
  paper: "studio.companion.rps.paper",
  scissors: "studio.companion.rps.scissors",
}

export function CompanionRockPaperScissorsGame(props: CompanionGameProps) {
  const [state, setState] = useState(createCompanionRpsState)
  const [last, setLast] = useState<{ pet: CompanionRpsThrow; outcome: CompanionRoundOutcome } | null>(null)

  function throwHand(hand: CompanionRpsThrow) {
    const round = playCompanionRpsRound({ state, player: hand })
    setState(round.state)
    const outcome: CompanionRoundOutcome =
      round.result === "win" ? "win" : round.result === "lose" ? "loss" : "draw"
    setLast({ pet: round.pet, outcome })
    props.onFinish({ outcome })
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex gap-2">
        {COMPANION_RPS_THROWS.map((hand) => (
          <button key={hand} type="button" className={ACTION} onClick={() => throwHand(hand)}>
            {t(RPS_KEYS[hand])}
          </button>
        ))}
      </div>
      {last ? (
        <p className="text-xs text-[var(--ui-text-secondary)]">{t(RPS_KEYS[last.pet])}</p>
      ) : null}
      <ResultLine outcome={last?.outcome ?? null} />
      <p className="text-xs text-[var(--ui-text-secondary)]">
        {t("studio.companion.streak", { value: state.streak })}
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Memory pairs
// ---------------------------------------------------------------------------

const MEMORY_FACES = ["+", "*", "#", "~", "=", "@", "%", "&"]

export function CompanionMemoryGame(props: CompanionGameProps) {
  const [state, setState] = useState(() => createCompanionMemoryState())
  const [done, setDone] = useState(false)

  useEffect(() => {
    if (!state.resolving || props.paused) return
    const timer = setTimeout(() => setState((current) => settleCompanionMemory(current)), COMPANION_MEMORY_REVEAL_MS)
    return () => clearTimeout(timer)
  }, [state.resolving, props.paused])

  useEffect(() => {
    if (done || !isCompanionMemoryComplete(state)) return
    setDone(true)
    props.onFinish({ outcome: "win", score: scoreCompanionMemory(state) })
  }, [state, done, props])

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="grid grid-cols-4 gap-1">
        {state.cards.map((card) => {
          const visible = isCompanionMemoryCardVisible(state, card.id)
          return (
            <button
              key={card.id}
              type="button"
              className={`${CELL} size-[var(--cv-control-md)] text-sm font-semibold ${card.matched ? "opacity-60" : ""}`}
              aria-label={t("studio.companion.game.memory")}
              {...inert(visible || state.resolving)}
              onClick={() => setState((current) => flipCompanionMemoryCard(current, card.id))}
            >
              {visible ? MEMORY_FACES[card.value % MEMORY_FACES.length] : ""}
            </button>
          )
        })}
      </div>
      <p className="text-xs text-[var(--ui-text-secondary)]">
        {t("studio.companion.score", { value: state.moves })}
      </p>
      <Button variant="native" size="unstyled"
        type="button"
        className={ACTION}
        onClick={() => {
          setDone(false)
          setState(createCompanionMemoryState())
        }}
      >
        {t("studio.companion.playAgain")}
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Catch the bug
// ---------------------------------------------------------------------------

export function CompanionCatchTheBugGame(props: CompanionGameProps) {
  const [state, setState] = useState(() => createCompanionBugState({ nowMs: Date.now() }))
  const pausedAt = useRef<number | null>(null)
  const reported = useRef(false)

  useEffect(() => {
    // Paused means a run wants the user's attention; a reaction game that keeps
    // running while the answer arrives is a game that costs you the answer.
    if (state.over) return
    if (props.paused) {
      pausedAt.current ??= Date.now()
      return
    }
    if (pausedAt.current !== null) {
      const elapsed = Math.max(0, Date.now() - pausedAt.current)
      pausedAt.current = null
      setState(current => ({ ...current, hopAtMs: current.hopAtMs + elapsed }))
    }
    const timer = setInterval(() => {
      setState((current) => tickCompanionBug({ state: current, nowMs: Date.now() }))
    }, 120)
    return () => clearInterval(timer)
  }, [state.over, props.paused])

  useEffect(() => {
    if (!state.over || reported.current) return
    reported.current = true
    props.onFinish({ outcome: state.score > 0 ? "win" : "loss", score: state.score })
  }, [state.over, state.score, props])

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="grid grid-cols-4 gap-1">
        {Array.from({ length: COMPANION_BUG_GRID * COMPANION_BUG_GRID }, (_unused, cell) => (
          <button
            key={cell}
            type="button"
            className={`${cell === state.cell && !state.over ? CELL_LIT : CELL} size-[var(--cv-control-md)] text-sm`}
            aria-label={t("studio.companion.game.bug")}
            {...inert(state.over || props.paused)}
            onClick={() => {
              if (state.over || props.paused) return
              setState((current) => tapCompanionBugCell({ state: current, cell, nowMs: Date.now() }))
            }}
          >
            {cell === state.cell && !state.over ? "*" : ""}
          </button>
        ))}
      </div>
      <p className="text-xs text-[var(--ui-text-secondary)]">
        {t("studio.companion.score", { value: state.score })}
      </p>
      <Button variant="native" size="unstyled"
        type="button"
        className={ACTION}
        onClick={() => {
          reported.current = false
          setState(createCompanionBugState({ nowMs: Date.now() }))
        }}
      >
        {t("studio.companion.playAgain")}
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tile merge
// ---------------------------------------------------------------------------

const ARROWS: Readonly<Record<string, CompanionTileDirection>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
}

export function CompanionTileMergeGame(props: CompanionGameProps) {
  const [state, setState] = useState(() => createCompanionTileState())
  const reported = useRef(false)
  const surface = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!state.over || reported.current) return
    reported.current = true
    props.onFinish({ outcome: state.won ? "win" : "loss", score: state.score })
  }, [state.over, state.won, state.score, props])

  const move = useCallback((direction: CompanionTileDirection) => {
    setState((current) => applyCompanionTileMove({ state: current, direction }).state)
  }, [])

  const tiles = useMemo(() => state.board, [state.board])

  return (
    <div className="flex flex-col items-center gap-2">
      <div
        ref={surface}
        tabIndex={0}
        role="application"
        aria-label={t("studio.companion.game.tiles")}
        className="grid grid-cols-4 gap-1 rounded-md p-1 outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-ring-focus)]"
        onKeyDown={(event) => {
          const direction = ARROWS[event.key]
          if (!direction) return
          event.preventDefault()
          move(direction)
        }}
      >
        {tiles.map((value, index) => (
          <div key={index} className={`${CELL} size-[var(--cv-control-md)] text-xs font-semibold ${value === 0 ? "opacity-40" : ""}`}>
            {value === 0 ? "" : value}
          </div>
        ))}
      </div>
      <p className="text-xs text-[var(--ui-text-secondary)]">{t("studio.companion.tiles.hint")}</p>
      <div className="flex items-center gap-2">
        <p className="text-xs text-[var(--ui-text-secondary)]">
          {t("studio.companion.score", { value: state.score })}
        </p>
        <Button variant="native" size="unstyled"
          type="button"
          className={ACTION}
          onClick={() => {
            reported.current = false
            setState(createCompanionTileState())
            surface.current?.focus()
          }}
        >
          {t("studio.companion.playAgain")}
        </Button>
      </div>
    </div>
  )
}

export const COMPANION_GAME_COMPONENTS = {
  tictactoe: CompanionTicTacToeGame,
  rps: CompanionRockPaperScissorsGame,
  memory: CompanionMemoryGame,
  bug: CompanionCatchTheBugGame,
  tiles: CompanionTileMergeGame,
} as const

export const COMPANION_GAME_LABEL_KEYS = {
  tictactoe: "studio.companion.game.tictactoe",
  rps: "studio.companion.game.rps",
  memory: "studio.companion.game.memory",
  bug: "studio.companion.game.bug",
  tiles: "studio.companion.game.tiles",
} as const
