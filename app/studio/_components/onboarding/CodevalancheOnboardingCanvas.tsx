"use client"

import { AsciiCanvas, useAsciiReducedMotion } from "@/components/ui/ascii-canvas"
import { FullscreenLayer } from "@/components/ui/dialog"

import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"

import { cn } from "@/lib/utils"
import {
  isCodevalancheOnboardingActivationTarget,
  isCodevalancheOnboardingTextEntryTarget,
  resolveCodevalancheOnboardingKeyIntent,
} from "@/lib/desktop/onboarding/codevalancheOnboardingPresentation"
import type { CodevalancheOnboardingView } from "@/lib/desktop/onboarding/codevalancheOnboardingMachine"
import type { CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"

/** One stable card, with named steps and an always-reachable exit. */
export function CodevalancheOnboardingCanvas(input: {
  readonly view: CodevalancheOnboardingView
  readonly renderCard: (slideId: CodevalancheOnboardingSlideId) => ReactNode
  readonly onBack: () => void
  readonly onContinue: () => void
  /**
   * Whether THIS slide's own requirement is met, for the Enter key only.
   *
   * Enter is the key a reader presses without looking, so it must not walk past
   * the one statement in this flow that has to be read: the privacy disclosure
   * is acknowledged with a checkbox, and until it is ticked Enter does nothing.
   * The mouse path is unchanged — Continue was never disabled and is not
   * disabled now; this gates the keyboard shortcut, not the button.
   */
  readonly canAdvanceOnEnter?: boolean
  readonly busy?: boolean
}) {
  // Subscribed for its re-render alone: the cards translate at render time
  // (`translateCodevalancheStudio`), so a language change has to render them
  // again, and this is the component that renders them.
  useCodevalancheStudioLocalization()
  const focusRef = useRef<HTMLDivElement | null>(null)
  const previousPosition = useRef(input.view.position)
  const [direction, setDirection] = useState<"forward" | "back">("forward")

  useEffect(() => {
    setDirection(input.view.position >= previousPosition.current ? "forward" : "back")
    previousPosition.current = input.view.position
    // Focus the card, not its first control: landing on a button reads the
    // button before the card, which is the wrong order for anyone who cannot
    // see what just moved.
    focusRef.current?.focus({ preventScroll: true })
  }, [input.view.position])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (input.busy || event.defaultPrevented) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const intent = resolveCodevalancheOnboardingKeyIntent({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        isTextEntry: isCodevalancheOnboardingTextEntryTarget(target),
        // A focused button or link already answers Enter by activating itself.
        // Handling it here as well would fire Continue AND the button's own
        // click, which on the last slide finished the walk twice.
        isActivation: isCodevalancheOnboardingActivationTarget(target),
        canAdvance: input.canAdvanceOnEnter !== false,
      })
      if (intent === "forward") {
        event.preventDefault()
        input.onContinue()
        return
      }
      if (intent === "back" && input.view.canGoBack) {
        event.preventDefault()
        input.onBack()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [input])

  // The one slide that is rendered. `view.slide.id` is the machine's answer and
  // the rail's `isCurrent` is a projection of it, so reading it from the machine
  // keeps the card and the pager from ever disagreeing about where we are.
  const currentSlideId = input.view.slide.id

  // Mount gate for the portal: `document` does not exist during the server
  // render, and a portal is the only way this scrim can cover the viewport —
  // see the comment where it is rendered.
  const reducedMotion = useAsciiReducedMotion()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  return (
    <div
      aria-busy={input.busy || undefined}
      data-testid="codevalanche-onboarding-canvas"
      className="codevalanche-onboarding-deck relative flex min-h-0 w-full min-w-0 flex-1 flex-col"
    >
      {/* Our own scrim, over the dialog's — PORTALED, and that is not a style
          choice.

          The shared DialogOverlay is `bg-black/50`, which on the light theme
          leaves the Studio behind fully legible: the composer's own headline
          was competing with the card the user is meant to be reading. Editing
          that component for one caller is not on, so the deck paints its own
          wash.

          It has to leave this subtree to do it. DialogContent is
          `translate-x-[-50%] translate-y-[-50%]`, and a transformed ancestor
          becomes the containing block for `position: fixed` — so a `fixed
          inset-0` child painted a rectangle the size of the dialog instead of
          the viewport, which is exactly what it looked like. A portal to the
          body escapes the transform. */}
      {mounted ? createPortal(
        <FullscreenLayer aria-hidden className="codevalanche-onboarding-scrim z-40">
          {/* The first run's backdrop (Maintainer, 10 Dec 2026): the same avalanche
              the intro and the Welcome stand on, so the walk is one scene. */}
          <AsciiCanvas variant="avalanche" quietZone={false} reducedMotion={reducedMotion} />
        </FullscreenLayer>,
        document.body,
      ) : null}

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-2 py-4 sm:px-8 sm:py-6">
        {/* THE STAGE, AND THE ONLY CARD THERE IS.

            One card is rendered per step. Not one shown and two hidden: the
            neighbours are not in the DOM at all, are not laid out offscreen,
            and are not preloaded. `overflow-hidden` on this row is a second
            fence rather than the mechanism — there is nothing outside the
            stage for it to clip.

            The deck that preceded this drew the previous and next cards
            half-scaled on either side, and the number of them that happened to
            exist decided where the focused card sat: one neighbour on step 1,
            two on step 2, one on step 3, which walked the card 222px sideways
            at every press. Positioning them out of flow fixed the geometry;
            the owner's answer to the idea itself was that they must not be
            shown under any circumstances. A wizard shows the step you are on.

            The height lives on `.codevalanche-onboarding-stage` in globals.css
            rather than in an arbitrary utility here: Tailwind emitted NO rule
            at all for an arbitrary height utility whose `min()` read a custom
            property, which measured as the class being present on the element
            and the height still being the content's. One stylesheet rule, one
            place to read it. */}
        <div
          data-testid="codevalanche-onboarding-stage"
          className="codevalanche-onboarding-stage relative w-full max-w-[var(--cv-size-onboarding-canvas-max-w)] shrink-0 lg:max-w-[var(--cv-size-onboarding-canvas-max-w-wide)]"
        >
          <div
            key={currentSlideId}
            ref={focusRef}
            inert={input.busy || undefined}
            tabIndex={-1}
            data-direction={direction}
            data-testid={`codevalanche-onboarding-card-${currentSlideId}`}
            /* ONE BOX FOR EVERY SLIDE, in both axes.
               `absolute inset-0` is the assertion: the card is the stage, so
               its left, top, width and height are the stage's and a slide with
               more rows in it cannot change any of the four. A card that is
               47px taller than the last one used to move BOTH its edges
               (569 → 586 → 616px across the walk, the button walking 24px down
               while the top walked 23px up). Not expressible any more.

               `key` is the slide id, so React replaces the element rather than
               reusing it: the crossfade restarts, the body's scroll position
               does not carry over from the last step, and focus lands on the
               card that just arrived. */
            className={cn(
              "codevalanche-onboarding-card absolute inset-0 outline-none",
              direction === "back" && "codevalanche-onboarding-card--back",
            )}
          >
            {input.renderCard(currentSlideId)}
          </div>
        </div>
      </div>

      {/* The named steps and "Set up later" used to sit here, under the card.
          Final design (owner, 14 Nov 2026): they are one line in the card's
          own footer now (`CardFooter`), so the whole guide is one object. */}
    </div>
  )
}
