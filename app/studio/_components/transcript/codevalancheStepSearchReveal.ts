"use client"

import { useEffect, useState, type RefObject } from "react"

/**
 * COR-S (5 Dec 2026, T13 / §5b.5): Ctrl+F found a string that is only inside a
 * folded step (a command and what it printed). Choosing that result opens
 * exactly that step: the groups on its path and the step itself are held open
 * by an OVERLAY on top of the folds the reader had, the row is scrolled into
 * view and focused, and the match in its output is marked.
 *
 * Leaving the search (Escape while focus is in the transcript) drops the
 * overlay, so every fold is back as the reader left it -- and a fold the
 * reader opened or closed meanwhile keeps their choice, because their own
 * fold state was never changed by the search -- and the transcript goes back
 * to the reading place it had before the result was chosen.
 *
 * Module state, like `revealRequest.ts`: the sidebar that sets the target and
 * the step rows that read it are far apart in the tree.
 */

export type CodevalancheStepSearchReturnPoint = {
  workspaceId: string | null
  conversationId: string | null
  /** The address the reader was on; another conversation is reopened through it. */
  href: string
  /** The transcript's scroll offset when the result was chosen. */
  scrollTop: number | null
  /**
   * The message at the top of the view and how far its top sat from the
   * view's top: the place is returned against it, so a fold that closes above
   * or inside it does not move the reader.
   */
  anchor?: { messageId: string; offsetTop: number } | null
  /** The room held under the last turn then; the search landing drops it, the return gives it back. */
  spacerHeight?: number
}

export type CodevalancheStepSearchTarget = {
  workspaceId: string
  conversationId: string
  runId: string
  stepId: string
  query: string
  returnTo: CodevalancheStepSearchReturnPoint | null
  /** Overlay folds the reader took back (clicked) during the visit; they follow the reader's own state. */
  released: ReadonlySet<string>
  /** The row has been scrolled to once; a re-render does not scroll again. */
  revealed: boolean
}

let current: CodevalancheStepSearchTarget | null = null
const listeners = new Set<() => void>()

function publish(next: CodevalancheStepSearchTarget | null) {
  current = next
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readCodevalancheStepSearchTarget(): CodevalancheStepSearchTarget | null {
  return current
}

export function beginCodevalancheStepSearchReveal(input: {
  workspaceId: string
  conversationId: string
  runId: string
  stepId: string
  query: string
  returnTo: CodevalancheStepSearchReturnPoint | null
}): void {
  publish({ ...input, released: new Set(), revealed: false })
}

/** The step (or a group on its path) is held open only while the reader has not clicked it. */
export function isCodevalancheStepSearchHeldOpen(target: CodevalancheStepSearchTarget | null, foldId: string): boolean {
  return Boolean(target && !target.released.has(foldId))
}

/** The reader clicked a fold the search held open: from now on it is theirs. */
export function releaseCodevalancheStepSearchFold(foldId: string): void {
  if (!current || current.released.has(foldId)) return
  publish({ ...current, released: new Set([...current.released, foldId]) })
}

function markCodevalancheStepSearchRevealed(): void {
  if (!current || current.revealed) return
  current = { ...current, revealed: true }
}

/** Leaves the search: the overlay goes, and the reading place it came from is returned. */
function leaveCodevalancheStepSearch(): CodevalancheStepSearchReturnPoint | null {
  const returnTo = current?.returnTo ?? null
  publish(null)
  return returnTo
}

/** The target, for the rows of one run only (null for every other run). */
export function useCodevalancheStepSearchTarget(runId: string | null): CodevalancheStepSearchTarget | null {
  const [target, setTarget] = useState<CodevalancheStepSearchTarget | null>(current)
  useEffect(() => {
    const update = () => setTarget(current)
    update()
    return subscribe(update)
  }, [])
  return runId && target?.runId === runId ? target : null
}

/** The scrolling transcript around a node: the nearest ancestor that scrolls vertically. */
function findCodevalancheTranscriptScroller(node: Element | null): HTMLElement | null {
  for (let element = node?.parentElement ?? null; element; element = element.parentElement) {
    const overflow = typeof getComputedStyle === "function" ? getComputedStyle(element).overflowY : ""
    if (overflow === "auto" || overflow === "scroll") return element
  }
  return null
}

/**
 * The chosen step's row: once it is open in the page it is brought into view
 * (a few frames, while the transcript settles on the answer) and focused, and
 * Escape with focus in the transcript leaves the search. Escape anywhere else
 * (the composer, a menu, a dialog) is not this one's.
 */
export function useCodevalancheStepSearchLanding(row: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    const node = row.current
    if (!active || !node) return
    const scroller = findCodevalancheTranscriptScroller(node)
    let frame = 0
    let frames = 0
    const bring = () => {
      if (!current || current.revealed || !node.isConnected) return
      // The match, not only the row: a long output scrolls inside its own box,
      // and the marked line may be far below the box's first lines.
      const match = node.querySelector<HTMLElement>("[data-testid='codevalanche-step-search-match']")
      const shown = match ?? node
      if (!isShownThrough(shown, scroller)) shown.scrollIntoView({ block: "center", inline: "nearest" })
      frames += 1
      // The output can arrive a little after the row; wait for its mark a while longer.
      if (frames < 8 || (!match && frames < 30)) {
        frame = requestAnimationFrame(bring)
        return
      }
      node.querySelector<HTMLElement>("[data-step-row]")?.focus({ preventScroll: true })
      markCodevalancheStepSearchRevealed()
    }
    if (current && !current.revealed) frame = requestAnimationFrame(bring)
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
      const target = event.target
      if (!(target instanceof Node) || !scroller?.contains(target)) return
      event.preventDefault()
      returnFromCodevalancheStepSearch(scroller)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [active, row])
}

/** Whole inside every box that scrolls around it, up to and including the transcript. */
function isShownThrough(node: HTMLElement, scroller: HTMLElement | null): boolean {
  const box = node.getBoundingClientRect()
  for (let element = node.parentElement; element; element = element.parentElement) {
    if (element === scroller || element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1) {
      const overflow = typeof getComputedStyle === "function" ? getComputedStyle(element) : null
      const scrolls = element === scroller || (overflow !== null && /auto|scroll/.test(`${overflow.overflowY} ${overflow.overflowX}`))
      if (scrolls) {
        const view = element.getBoundingClientRect()
        if (box.top < view.top || box.bottom > view.bottom || box.left < view.left || box.right > view.right) return false
      }
    }
    if (element === scroller) break
  }
  return true
}

/**
 * Leaves the search and goes back: the same conversation scrolls back to the
 * offset it had (after the folds the search held have closed again); another
 * conversation is reopened at its address, where the transcript restores the
 * reading place it keeps for it.
 */
export function returnFromCodevalancheStepSearch(scroller: HTMLElement | null, win: Window = window): void {
  const back = leaveCodevalancheStepSearch()
  if (!back) return
  const here = new URL(win.location.href)
  const sameConversation = back.conversationId !== null && back.conversationId === here.searchParams.get("conversationId")
    && back.workspaceId === here.searchParams.get("workspaceId")
  if (!sameConversation) {
    win.history.pushState(null, "", back.href)
    return
  }
  if (!scroller || back.scrollTop === null) return
  // The folds the search held close in the render the leave causes, and their
  // contents (a long output, a lazy group) can take a few frames more to go.
  // The place is set again every frame until it has held for a few in a row.
  let frames = 0
  let steady = 0
  const settle = () => {
    if (!scroller.isConnected) return
    const top = readReturnTop(scroller, back)
    giveBackRoom(scroller, back, top)
    if (Math.abs(scroller.scrollTop - top) > 0.5) {
      scroller.scrollTo({ top, behavior: "auto" })
      steady = 0
    } else {
      steady += 1
    }
    frames += 1
    if (frames < 60 && steady < 4) win.requestAnimationFrame(settle)
  }
  win.requestAnimationFrame(settle)
}

/** The offset that puts the reader back: against their anchor message when it is still there. */
function readReturnTop(scroller: HTMLElement, back: CodevalancheStepSearchReturnPoint): number {
  const anchor = back.anchor
  const element = anchor ? findMessageElement(scroller, anchor.messageId) : null
  if (!anchor || !element) return back.scrollTop ?? scroller.scrollTop
  const view = scroller.getBoundingClientRect()
  return Math.max(0, element.getBoundingClientRect().top - view.top + scroller.scrollTop - anchor.offsetTop)
}

/**
 * Landing on a result releases the room held under the last turn, so an
 * offset near the end can no longer be reached. Up to the room there was
 * when the result was chosen is given back -- never more.
 */
function giveBackRoom(scroller: HTMLElement, back: CodevalancheStepSearchReturnPoint, top: number): void {
  const spacer = scroller.querySelector<HTMLElement>("[data-testid='chat-anchor-spacer']")
  const held = back.spacerHeight ?? 0
  if (!spacer || held <= 0) return
  const missing = top - (scroller.scrollHeight - scroller.clientHeight)
  if (missing <= 0.5) return
  const now = spacer.getBoundingClientRect().height
  const next = Math.min(held, now + Math.ceil(missing))
  if (next > now) spacer.style.height = `${Math.round(next)}px`
}

function findMessageElement(scroller: HTMLElement, messageId: string): HTMLElement | null {
  for (const element of scroller.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (element.dataset.messageId === messageId) return element
  }
  return null
}

/** The first message whose box reaches below the view's top: the one being read. */
function readReadingAnchor(scroller: HTMLElement): { messageId: string; offsetTop: number } | null {
  const view = scroller.getBoundingClientRect()
  for (const element of scroller.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = element.getBoundingClientRect()
    if (box.bottom <= view.top || box.height === 0) continue
    // A message nested in another counts once: the outer one is met first.
    const messageId = element.dataset.messageId
    if (!messageId) continue
    return { messageId, offsetTop: box.top - view.top }
  }
  return null
}

/** Where the reader is now, read before a search result moves them. */
export function captureCodevalancheStepSearchReturnPoint(doc: Document = document): CodevalancheStepSearchReturnPoint {
  const url = new URL(doc.location.href)
  const scroller = findCodevalancheTranscriptScroller(doc.querySelector("[data-message-id]"))
  return {
    workspaceId: url.searchParams.get("workspaceId"),
    conversationId: url.searchParams.get("conversationId"),
    href: url.toString(),
    scrollTop: scroller ? scroller.scrollTop : null,
    anchor: scroller ? readReadingAnchor(scroller) : null,
    spacerHeight: scroller?.querySelector<HTMLElement>("[data-testid='chat-anchor-spacer']")?.getBoundingClientRect().height ?? 0,
  }
}

const COMBINING_MARK = /[̀-ͯ]/

/**
 * The first place the query's words are found in `text`, ignoring case and
 * accents as the search does, as a range of `text` itself. The longest word
 * is the one marked (it is the one that found the step).
 */
export function findCodevalancheStepSearchMatch(text: string, query: string): { start: number; end: number } | null {
  const words = query.trim().split(/\s+/).map(foldText).filter(Boolean)
  if (words.length === 0) return null
  const word = words.reduce((longest, next) => next.length > longest.length ? next : longest)
  // Fold `text` one character at a time, keeping where each folded unit came from.
  let folded = ""
  const starts: number[] = []
  const ends: number[] = []
  let index = 0
  for (const character of text) {
    const piece = foldText(character)
    for (let unit = 0; unit < piece.length; unit += 1) {
      starts.push(index)
      ends.push(index + character.length)
    }
    folded += piece
    index += character.length
  }
  const at = folded.indexOf(word)
  if (at < 0) return null
  return { start: starts[at]!, end: ends[at + word.length - 1]! }
}

function foldText(value: string): string {
  return value.toLowerCase().normalize("NFD").split("").filter((unit) => !COMBINING_MARK.test(unit)).join("")
}
