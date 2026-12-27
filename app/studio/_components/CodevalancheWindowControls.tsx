"use client"

import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"

import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import {
  readCodevalancheWindowControlsModel,
  type CodevalancheWindowControlsButton,
  type CodevalancheWindowControlsModel,
} from "./codevalancheWindowControlsModel"

/**
 * Variant-B titlebar: the renderer-drawn window controls (owner decision, final).
 *
 * On the Tauri shell for Windows/Linux the window has no system frame at all
 * (`decorations: false`), so this strip IS the titlebar: it reserves the height
 * the shell reports, marks itself as the drag region with the attribute the
 * shell names, and drives the three shell commands behind real `<button>`
 * elements. Where the `windowControls` surface does not exist this component
 * renders nothing. On the macOS
 * shell `rendererDrawsControls` is false — the native traffic lights are
 * already there — and only the drag strip renders.
 *
 * DELIBERATELY NO `onDoubleClick` HANDLER: Tauri's injected drag script
 * already maximizes on a double-click of the drag region. A handler here would
 * toggle twice and visibly restore the window the user just maximized.
 */

function glyphFor(id: CodevalancheWindowControlsButton["id"]) {
  // 10x10 stroke glyphs matching the Windows caption vocabulary.
  if (id === "minimize") {
    return (
      <svg className="size-2.5" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <line x1="0.5" y1="5" x2="9.5" y2="5" stroke="currentColor" strokeWidth="1" />
      </svg>
    )
  }
  if (id === "toggleMaximize") {
    return (
      <svg className="size-2.5" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
      </svg>
    )
  }
  return (
    <svg className="size-2.5" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <line x1="0.5" y1="0.5" x2="9.5" y2="9.5" stroke="currentColor" strokeWidth="1" />
      <line x1="9.5" y1="0.5" x2="0.5" y2="9.5" stroke="currentColor" strokeWidth="1" />
    </svg>
  )
}

/**
 * The controls model, or `null` where the renderer does not draw them.
 *
 * The native titlebar mounts without SSR and needs its pre-page bridge on the
 * first commit. SSR branches retain their empty hydration snapshot; a layout
 * read resolves those controls before paint, without a passive-effect gap.
 */
const subscribeToWindowControls = () => () => {}
const serverWindowControlsModel = () => null
const useWindowControlsLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect
const readCurrentWindowControlsModel = () => readCodevalancheWindowControlsModel(typeof window === "undefined" ? undefined : window)

export function useCodevalancheWindowControlsModel() {
  const [model, setModel] = useState<CodevalancheWindowControlsModel | null>(readCurrentWindowControlsModel)

  useWindowControlsLayoutEffect(() => {
    setModel(readCurrentWindowControlsModel())
  }, [])

  return useSyncExternalStore(subscribeToWindowControls, () => model, serverWindowControlsModel)
}

/**
 * The three buttons alone, for a row that already exists.
 *
 * The owner rejected stacked rows outright, so on the Studio these live INSIDE
 * the titlebar that already carries File/Edit/View rather than in a strip above
 * it. The parent supplies the height, the background and the drag region; this
 * supplies only the buttons.
 *
 * They sit inside the drag region on purpose and stay clickable: Tauri's
 * injected drag script acts on the element carrying the drag attribute, and a
 * child `<button>` does not carry it.
 */
export function CodevalancheWindowControlsButtons(input: {
  model: CodevalancheWindowControlsModel
}) {
  return (
    <div className="ms-2 flex shrink-0 items-stretch justify-end self-stretch">
      {input.model.buttons.map((button) => (
        <CodevalancheWindowCaptionButton key={button.id} button={button} />
      ))}
    </div>
  )
}

/**
 * The standalone strip, for the chrome branches where the Studio titlebar does
 * NOT render — sign-in and loading. Every window state keeps a close button.
 */
export function CodevalancheWindowControls() {
  const model = useCodevalancheWindowControlsModel()

  if (!model) return null

  return (
    <div
      {...{ [model.dragRegionAttribute]: "" }}
      data-testid="codevalanche-window-controls"
      className="flex shrink-0 select-none items-stretch justify-end bg-[var(--cv-bg)]"
      style={{ height: model.stripHeight }}
    >
      {model.buttons.map((button) => (
        <CodevalancheWindowCaptionButton key={button.id} button={button} />
      ))}
    </div>
  )
}

/**
 * The caption that stays reachable over every cover.
 *
 * Mounted once, portalled to `<body>` above every layer the product declares,
 * and hidden by CSS until a cover is present — so the titlebar the user
 * normally clicks (the Studio row, the standalone strip) is untouched and this
 * is never a second set of buttons on screen. While it shows it is the window's
 * titlebar: a drag strip across the top and the same three shell commands.
 *
 * Over a modal dialog the pointer press stops here: the dialog primitive
 * dismisses on a press outside its content, and moving or minimizing the
 * window is not an answer to the question it asks. The buttons also refuse
 * focus on press, so a dialog's focus trap is not disturbed either.
 */
export function CodevalancheWindowCoverCaption() {
  const model = useCodevalancheWindowControlsModel()

  if (!model) return null

  return createPortal(
    <div
      data-testid="codevalanche-window-cover-caption"
      className="codevalanche-window-cover-caption"
      style={{ height: `var(--codevalanche-window-cover-height, ${model.stripHeight}px)` }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div {...{ [model.dragRegionAttribute]: "" }} className="min-w-0 flex-1 self-stretch" />
      <div className="flex shrink-0 items-stretch" onMouseDown={(event) => event.preventDefault()}>
        {model.buttons.map((button) => (
          <CodevalancheWindowCaptionButton key={button.id} button={button} />
        ))}
      </div>
    </div>,
    document.body,
  )
}

/** Both titlebar placements retain the same caption geometry and shell actions. */
function CodevalancheWindowCaptionButton(input: { button: CodevalancheWindowControlsButton }) {
  const button = input.button
  // This row draws nothing else that changes, so it follows the language on its own.
  const { t } = useCodevalancheStudioLocalization()
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      data-testid={PLAYLIST_TEST_IDS.windowButton(button.id)}
      aria-label={t(button.labelKey)}
      title={t(button.labelKey)}
      onClick={() => void button.invoke().catch(() => {})}
      className={[
        "grid w-12 place-items-center rounded-none text-[var(--cv-fg-muted)] focus-visible:ring-inset focus-visible:ring-offset-0",
        // The red close hover is the Windows caption convention in both themes.
        button.id === "close"
          ? "hover:bg-[var(--cv-color-window-close-hover)] hover:text-white"
          : "ui-hover-surface hover:text-[var(--codevalanche-neutral-950)]",
      ].join(" ")}
    >
      {glyphFor(button.id)}
    </Button>
  )
}
