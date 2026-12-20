"use client"

import type { CSSProperties } from "react"
import { BrowserCursor } from "@/components/ui/icons"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { flattenDesktopModelOptions } from "@/lib/desktop/codevalancheDesktopModelPickerBridge.ts"
import { providerBrandColorClassName, providerBrandFill, resolveProviderBrandGradient, type ProviderBrandId } from "@/lib/ui/provider-brand-identity.ts"
import type { CodevalancheBrowserAgentActivity, CodevalancheBrowserAgentActor } from "./codevalancheStudioBrowserAgentActivity.ts"
import { Button } from "@/components/ui/button"

/** The picker's label for the run's selected model ("claude:claude-opus-5-5" → "Opus 5.5"), as the coordinator reads it. Unknown: null, never a guess. */
function browserAgentModelLabel(actor: CodevalancheBrowserAgentActor): string | null {
  const id = actor.selectedModelId?.trim()
  if (!id) return null
  return flattenDesktopModelOptions().find(model => model.id === id && !model.isStaticPlaceholder)?.label ?? null
}

export function browserAgentName(actor: CodevalancheBrowserAgentActor): string {
  // No nickname: the model's label names the agent ("Opus 5.5 is using this page"), as on the coordinator.
  return actor.agentName?.trim() || browserAgentModelLabel(actor) || studioT("studio.browserAgent.agent")
}

export function browserAgentTabDescription(activity: CodevalancheBrowserAgentActivity, waiting: boolean): string | null {
  const agent = browserAgentName(activity.actor)
  if (waiting) return studioT("studio.browserAgent.waitingForPermission", { agent })
  if (activity.status !== "idle") {
    const model = browserAgentModelLabel(activity.actor) || activity.actor.modelName?.trim()
    // When the model already names the agent, it is not repeated after it.
    return model && activity.actor.agentName?.trim() ? studioT("studio.browserAgent.usingTab", { agent, model }) : studioT("studio.browserAgent.usingTabWithoutModel", { agent })
  }
  if (!activity.openedBy) return null
  const opener = browserAgentName(activity.openedBy)
  return Number.isFinite(activity.openedBy.at)
    ? studioT("studio.browserAgent.openedBy", { agent: opener, time: formatCodevalancheStudioDateTime(activity.openedBy.at) })
    : studioT("studio.browserAgent.openedByWithoutTime", { agent: opener })
}

/** Tab 6, badges 6-7: the name and colour the page overlay draws for this run. A plain hex, never a URL or a class. */
export function browserAgentOverlayStyle(actor: CodevalancheBrowserAgentActor): { label: string; color: string } {
  const hex = (value: string | undefined) => value && /^#[0-9a-f]{6}$/iu.test(value) ? value : null
  const color = hex(resolveProviderBrandGradient(actor.providerId)?.stops[0]?.color) ?? hex(providerBrandFill(actor.providerId, "light")) ?? "#168BFF"
  return { label: browserAgentName(actor).slice(0, 64), color }
}

/** The same provider ramp as its existing brand mark, applied to the reserved frame. */
export function browserAgentFrameStyle(providerId: ProviderBrandId | null, waiting: boolean): CSSProperties {
  const gradient = waiting ? null : resolveProviderBrandGradient(providerId)
  return {
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: waiting ? "var(--cv-warning)" : "currentColor",
    ...(gradient ? { borderImageSource: `linear-gradient(135deg, ${gradient.stops.map(stop => `${stop.color} ${stop.offset * 100}%`).join(", ")})`, borderImageSlice: 1 } : {}),
  }
}

/** Small action cursor over the real site icon. Never a simulated pointer in the page. */
export function CodevalancheStudioBrowserAgentMark(input: { activity: Pick<CodevalancheBrowserAgentActivity, "actor" | "status">; waiting?: boolean; className?: string }) {
  const waiting = input.waiting === true
  if (input.activity.status === "idle" && !waiting) return null
  const gradient = waiting ? null : resolveProviderBrandGradient(input.activity.actor.providerId)
  return (
    <BrowserCursor
      aria-hidden="true"
      data-testid="codevalanche-browser-agent-mark"
      data-agent-state={waiting ? "waiting" : input.activity.status}
      gradient={gradient}
      className={[
        "pointer-events-none size-[var(--cv-icon)] shrink-0 overflow-visible",
        waiting ? "text-[var(--cv-warning)]" : providerBrandColorClassName(input.activity.actor.providerId),
        !waiting && input.activity.status === "acting" ? "animate-pulse motion-reduce:animate-none" : "",
        input.className,
      ].filter(Boolean).join(" ")}
    />
  )
}

/**
 * The app's bottom band, outside the page. Take over / Give back (tab 6, badge 8)
 * live only here: the page never draws or receives them.
 */
export function CodevalancheStudioBrowserAgentStatus(input: { activity: CodevalancheBrowserAgentActivity; waiting: boolean; held?: boolean; onTakeOver?: () => void; onGiveBack?: () => void }) {
  const agent = browserAgentName(input.activity.actor)
  const held = input.held === true
  const text = held ? "studio.browserAgent.youHaveTab" : input.waiting ? "studio.browserAgent.waitingForPermission" : "studio.browserAgent.usingPage"
  const action = held ? input.onGiveBack : input.onTakeOver
  return (
    <div data-testid="codevalanche-browser-agent-status" data-held={held ? "true" : undefined} className="flex shrink-0 flex-wrap items-center justify-center gap-2 bg-[var(--cv-surface)] px-3 py-2 text-platform-caption text-[var(--cv-fg)]">
      <span role="status" className="flex min-w-0 items-center gap-2">
        <CodevalancheStudioBrowserAgentMark activity={input.activity} waiting={input.waiting || held} />
        <span className="min-w-0 break-words [overflow-wrap:anywhere]">{studioT(text, { agent })}</span>
      </span>
      {action ? (
        <Button variant="native" size="unstyled" type="button" data-testid={held ? "codevalanche-browser-agent-give-back" : "codevalanche-browser-agent-take-over"} onClick={action}
          className="min-h-6 shrink-0 rounded-[var(--ui-radius-sm)] border border-[var(--cv-border)] px-2 ui-hover-surface focus-visible:outline-2 focus-visible:outline-[var(--cv-border-strong)]">
          {studioT(held ? "studio.browserAgent.giveBack" : "studio.browserAgent.takeOver")}
        </Button>
      ) : null}
    </div>
  )
}
