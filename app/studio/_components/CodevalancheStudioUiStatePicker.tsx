"use client"

/**
 * The dev-only switch that drives codevalancheStudioUiStateOverride.
 *
 * It renders NOTHING outside a development build — the guard is the same
 * build-time constant the override module uses, so in a production bundle this
 * component's body is unreachable and the catalog it names is tree-shaken with
 * it. There is deliberately no setting, no flag file and no server route that
 * can turn it on: a switch that ships and is merely "off" is a switch somebody
 * can find.
 *
 * It is styled as part of the product rather than as a debug console — the
 * first draft used a monospace amber panel, which put a second visual language
 * on top of the very screen it exists to let somebody judge. A harness that
 * looks foreign is a harness that distorts the thing under review, so this uses
 * the app's own surface, border and radius tokens; only the small dot marks it
 * as a dev affordance.
 *
 * And it MOVES. A parked pill in the bottom-right corner sits exactly where the
 * composer's send control, the model trigger and the run-context row live, so
 * the one tool for judging the UI was covering the UI — the owner could not see
 * what he was being asked to decide about. Drag it by the pill, or by the
 * panel's header while it is open; the position is remembered for the session
 * and re-clamped on resize, so it can never be dragged somewhere it cannot be
 * dragged back from.
 *
 * Selecting a case rewrites the query string with history.pushState (no
 * navigation, so the transcript and composer keep their state) and tells the
 * override hook to re-read it.
 */
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { ChevronDown, GripVertical, X } from "@/components/ui/icons"
import {
  CODEVALANCHE_STUDIO_UI_STATE_CASES,
  CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM,
  isCodevalancheStudioUiStateOverrideEnabled,
  storeCodevalancheStudioUiStateCase,
} from "./containers/codevalancheStudioUiStateOverride"

const POSITION_STORAGE_KEY = "codevalanche.dev.uiStatePickerPosition"
/** Keeps the handle reachable no matter how small the window gets. */
const VIEWPORT_MARGIN = 8
/**
 * Below this, a pointer gesture is a click, not a drag. Without it every
 * selection would also nudge the panel by the pixel or two a finger moves
 * between press and release.
 */
const DRAG_THRESHOLD_PX = 4

type PickerPosition = { left: number; top: number }
type PickerCase = { caseId: string; label: string; covers: string }
type PickerPreview = {
  boundary: RefObject<HTMLDivElement | null>
  initiallyOpen?: boolean
  initialPosition?: PickerPosition
  cases: readonly PickerCase[]
}

function readStoredPosition(): PickerPosition | null {
  try {
    const raw = window.sessionStorage.getItem(POSITION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PickerPosition> | null
    if (!parsed || typeof parsed.left !== "number" || typeof parsed.top !== "number") return null
    return { left: parsed.left, top: parsed.top }
  } catch {
    // A private window, blocked site data, or a value some other build wrote.
    // Losing a remembered corner is not worth failing the harness over.
    return null
  }
}

function writeStoredPosition(position: PickerPosition | null) {
  try {
    if (position) window.sessionStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(position))
    else window.sessionStorage.removeItem(POSITION_STORAGE_KEY)
  } catch {
    // Same reasoning as the read: persistence is the nice-to-have, the drag is
    // the feature.
  }
}

function clampPicker(position: PickerPosition, size: { width: number; height: number }, bounds: { width: number; height: number }): PickerPosition {
  const maxLeft = Math.max(VIEWPORT_MARGIN, bounds.width - size.width - VIEWPORT_MARGIN)
  const maxTop = Math.max(VIEWPORT_MARGIN, bounds.height - size.height - VIEWPORT_MARGIN)
  return {
    left: Math.min(Math.max(position.left, VIEWPORT_MARGIN), maxLeft),
    top: Math.min(Math.max(position.top, VIEWPORT_MARGIN), maxTop),
  }
}

export function CodevalancheStudioUiStatePicker({ preview }: { preview?: PickerPreview } = {}) {
  const boundary = preview?.boundary
  const isolated = Boolean(preview)
  const cases = preview?.cases ?? CODEVALANCHE_STUDIO_UI_STATE_CASES
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [mounted, setMounted] = useState(false)
  const [open, setOpen] = useState(preview?.initiallyOpen ?? false)
  const [active, setActive] = useState<string>("")
  const [position, setPosition] = useState<PickerPosition | null>(preview?.initialPosition ?? null)
  const [dragging, setDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  // Set by a drag that passed the threshold, read and cleared by the click that
  // the browser fires immediately after the pointer is released.
  const suppressNextClickRef = useRef(false)
  const getBounds = useCallback(() => boundary?.current?.getBoundingClientRect() ?? {
    left: 0, top: 0, width: window.innerWidth, height: window.innerHeight,
  }, [boundary])

  useEffect(() => {
    if (!isCodevalancheStudioUiStateOverrideEnabled() || isolated) return
    setMounted(true)
    // Same precedence the hook uses, so the pill can never name a case the
    // transcript is not actually showing.
    let stored: string | null = null
    try { stored = window.sessionStorage.getItem("codevalanche.dev.uiState") } catch { stored = null }
    setActive(stored ?? (new URLSearchParams(window.location.search).get(CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM) || ""))
    setPosition(readStoredPosition())
  }, [isolated])

  // Escape closes it, the way every other transient surface in the app closes.
  useEffect(() => {
    if (!open || isolated) return
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, isolated])

  // A window that shrinks under a parked panel must not strand it off-screen.
  // Re-clamped against the element's CURRENT box, which changes when the panel
  // opens and closes, so the same position is legal in both states.
  useEffect(() => {
    if (!position) return
    function reclamp() {
      const box = containerRef.current?.getBoundingClientRect()
      if (!box) return
      setPosition((current) => (current
        ? clampPicker(current, { width: box.width, height: box.height }, getBounds())
        : current))
    }
    reclamp()
    window.addEventListener("resize", reclamp)
    const observer = boundary?.current ? new ResizeObserver(reclamp) : null
    if (observer && boundary?.current) observer.observe(boundary.current)
    return () => {
      window.removeEventListener("resize", reclamp)
      observer?.disconnect()
    }
  }, [position?.left, position?.top, open, boundary, getBounds])

  const startDrag = useCallback((event: React.PointerEvent<HTMLElement>) => {
    // Left button only, and never from a control inside the handle.
    if (event.button !== 0) return
    const container = containerRef.current
    if (!container) return
    const box = container.getBoundingClientRect()
    const grabOffsetX = event.clientX - box.left
    const grabOffsetY = event.clientY - box.top
    const origin = { x: event.clientX, y: event.clientY }
    let moved = false

    const onMove = (moveEvent: PointerEvent) => {
      if (!moved) {
        const distance = Math.hypot(moveEvent.clientX - origin.x, moveEvent.clientY - origin.y)
        if (distance < DRAG_THRESHOLD_PX) return
        moved = true
        setDragging(true)
      }
      const bounds = getBounds()
      const next = clampPicker(
        { left: moveEvent.clientX - grabOffsetX - bounds.left, top: moveEvent.clientY - grabOffsetY - bounds.top },
        { width: box.width, height: box.height },
        bounds,
      )
      setPosition(next)
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onUp)
      if (moved) {
        suppressNextClickRef.current = true
        // A drag released outside the handle might not synthesize a click.
        // Suppress only the release click, never the next deliberate press.
        window.setTimeout(() => { suppressNextClickRef.current = false }, 0)
        setDragging(false)
        setPosition((current) => {
          if (!isolated) writeStoredPosition(current)
          return current
        })
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
    window.addEventListener("pointercancel", onUp)
  }, [getBounds, isolated])

  if (!isCodevalancheStudioUiStateOverrideEnabled() || (!mounted && !isolated)) return null

  const activeCase = cases.find((entry) => entry.caseId === active)

  function select(caseId: string) {
    if (isolated) {
      setActive(caseId)
      return
    }
    const url = new URL(window.location.href)
    if (caseId) url.searchParams.set(CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM, caseId)
    else url.searchParams.delete(CODEVALANCHE_STUDIO_UI_STATE_QUERY_PARAM)
    window.history.pushState({}, "", url)
    storeCodevalancheStudioUiStateCase(caseId)
    setActive(caseId)
    window.dispatchEvent(new Event("codevalanche:ui-state-override"))
  }

  function resetPosition() {
    setPosition(null)
    if (!isolated) writeStoredPosition(null)
  }

  // A dragged position takes precedence over the default corner placement.
  const positioned = position !== null

  return (
    <div
      ref={containerRef}
      data-testid="codevalanche-ui-state-picker"
      data-picker-dragging={dragging ? "true" : undefined}
      className={`${isolated ? "absolute" : "fixed z-[var(--cv-layer-state-picker)]"} flex max-w-full flex-col items-end gap-2 ${positioned ? "" : isolated ? "bottom-2 end-2" : "cv-studio-ui-state-picker-default bottom-4 right-4"}`}
      onKeyDown={isolated ? (event) => { if (open && event.key === "Escape") setOpen(false) } : undefined}
      data-picker-open={open || undefined}
      style={positioned ? { left: position.left, top: position.top } : undefined}
    >
      {open ? (
        <div
          ref={panelRef}
          className="flex max-h-[var(--cv-size-ui-state-picker-max-h)] w-[var(--cv-size-ui-state-picker-w)] flex-col overflow-hidden rounded-[var(--ui-radius-xl)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] shadow-xl"
        >
          {/*
            The header is the drag handle while the panel is open: grabbing the
            pill underneath would mean reaching past the list to move it.
          */}
          <div
            onPointerDown={startDrag}
            className={`flex items-center justify-between gap-2 border-b border-[var(--ui-border-subtle)] px-3 py-2 ${
              dragging ? "cursor-grabbing" : "cursor-grab"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <GripVertical
                aria-hidden="true"
                className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]"
              />
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ui-warning)]" aria-hidden="true" />
              <p className="truncate text-platform-label font-semibold text-[var(--codevalanche-neutral-900)]">
                {studioT("studio.componentCopy.uiState")}
              </p>
              <span className="shrink-0 rounded-full bg-[var(--ui-bg-surface-2)] px-2 py-0 text-platform-caption font-medium uppercase tracking-[var(--cv-tracking-state-label)] text-[var(--ui-text-muted)]">
                {studioT("studio.componentCopy.development")}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {positioned ? (
                <button
                  type="button"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={resetPosition}
                  title={studioT("studio.componentCopy.resetPosition")}
                  className="rounded-[var(--cv-radius-control)] px-2 py-0 text-platform-caption font-medium text-[var(--ui-text-muted)] transition hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--codevalanche-neutral-900)]"
                >
                  {studioT("studio.componentCopy.reset")}
                </button>
              ) : null}
              <button
                type="button"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => setOpen(false)}
                aria-label={studioT("studio.componentCopy.closePicker")}
                className="flex h-6 w-6 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--ui-text-muted)] transition hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--codevalanche-neutral-900)]"
              >
                <X className="size-[var(--cv-icon)]" />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <CaseButton
              label={studioT("studio.componentCopy.realState")}
              covers={studioT("studio.componentCopy.realDescription")}
              selected={!active}
              onSelect={() => select("")}
            />
            {cases.map((entry) => (
              <CaseButton
                key={entry.caseId}
                label={entry.label}
                covers={entry.covers}
                selected={active === entry.caseId}
                onSelect={() => select(entry.caseId)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/*
        The pill is both the toggle and the handle. A press that travels more
        than a few pixels is a drag and its click is swallowed, so moving the
        thing never also opens it.
      */}
      <button
        type="button"
        onPointerDown={startDrag}
        onClick={() => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false
            return
          }
          setOpen((current) => !current)
        }}
        aria-expanded={open}
        title={studioT("studio.componentCopy.drag")}
        className={`flex max-w-[var(--cv-size-state-picker-label-width)] items-center gap-2 rounded-full border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] h-[var(--cv-control-md)] px-2 shadow-lg transition hover:bg-[var(--ui-bg-surface-hover)] ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <GripVertical
          aria-hidden="true"
          className="size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-placeholder)]"
        />
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ui-warning)]" aria-hidden="true" />
        <span className="truncate text-platform-caption font-medium text-[var(--codevalanche-neutral-800)]">
          {activeCase ? activeCase.label : studioT("studio.componentCopy.uiState")}
        </span>
        <ChevronDown
          className={`size-[var(--cv-icon)] shrink-0 text-[var(--ui-text-muted)] transition ${open ? "rotate-180" : ""}`}
        />
      </button>
    </div>
  )
}

function CaseButton(input: {
  label: string
  covers: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={input.onSelect}
      aria-pressed={input.selected}
      className={`block w-full rounded-[var(--cv-radius-control)] px-2 py-2 text-start transition ${
        input.selected
          ? "bg-[color-mix(in_srgb,var(--codevalanche-teal)_12%,var(--ui-bg-surface))]"
          : "hover:bg-[var(--ui-bg-surface-hover)]"
      }`}
    >
      <span
        className={`block text-platform-caption font-semibold ${
          input.selected ? "text-[var(--codevalanche-teal)]" : "text-[var(--codevalanche-neutral-900)]"
        }`}
      >
        {input.label}
      </span>
      <span className="mt-1 block text-platform-caption text-[var(--ui-text-muted)]">
        {input.covers}
      </span>
    </button>
  )
}
