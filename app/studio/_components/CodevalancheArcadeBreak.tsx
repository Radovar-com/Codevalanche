"use client"

import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { Button } from "@/components/ui/button"
import { Gamepad2 } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useArcadeEntry } from "./codevalancheArcadeEntry.ts"

// Loaded only for a long-running task.
// Hoisted once by React 19. The disclosure stays mounted as the button appears
// and disappears. Its parent remains display:contents whenever the action is absent.
const styles = `
.cv-arcade-status:has(> .cv-arcade-break) {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--cv-space-1);
  container-type: inline-size;
}
.cv-arcade-status:has(> .cv-arcade-break) > :first-child { overflow: hidden; }
`

export default function BreakAction() {
  const open = useArcadeEntry()?.startBreak
  const { t } = useCodevalancheStudioLocalization()
  if (!open) return null
  const label = t("studio.arcade.break")
  const title = [t("studio.arcade.working"), label, ARCADE_NAME].join(" · ")
  return <>
    <style href="cv-arcade-break" precedence="component">{styles}</style>
    <Button type="button" variant="ghost" size="xs" data-testid="arcade-break"
      aria-label={title} title={title}
      className="cv-arcade-break min-w-[var(--cv-control-sm)] max-w-1/2 px-[var(--cv-space-1)]"
      onMouseDown={event => event.preventDefault()}
      onClick={event => { event.stopPropagation(); open() }}>
      <Gamepad2 aria-hidden className="size-[var(--cv-icon-sm)]" />
      <span className="hidden truncate @[360px]:inline">{label}</span>
    </Button>
  </>
}
