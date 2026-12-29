"use client"

import { useContext, useEffect } from "react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ChevronDown, Ellipsis } from "@/components/ui/icons"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { showToast } from "@/components/ui/toast"
import { openArcadeWorkshop, useArcadeStudio } from "./codevalancheArcadeEntry.ts"
import { NEW_PROJECT_KIND_LOOKS, NEW_PROJECT_TOOL_LOOKS } from "./codevalancheStudioNewProjectLooks.ts"
import { CODEVALANCHE_STUDIO_PROJECT_KINDS, CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS, CODEVALANCHE_STUDIO_PROJECT_TOOLS,
  useCodevalancheStudioProjectSetup, writeCodevalancheStudioProjectSetup, type CodevalancheStudioProjectTool } from "./codevalancheStudioProjectKind.ts"
import { CreativeRail } from "./studioCreativeDock"

/** Opens the game workshop beside the conversation on screen. A draft becomes a real conversation first, so the game keeps its place. */
function useGameWorkshop() {
  const { t } = useCodevalancheStudioLocalization(), studio = useArcadeStudio(), creative = useContext(CreativeRail)
  const open = creative?.tool === "Arcade"
  const start = async () => {
    if (!studio) return
    const { workspaceId, conversationId } = studio.selected
    if (!isDraftWorkspaceConversationId(conversationId)) { openArcadeWorkshop({ workspaceId, conversationId }); return }
    if (!studio.mayOpen(workspaceId)) return
    try {
      const { arcadePlaces } = await import("./codevalancheArcadePlaces.ts")
      const key: unknown = JSON.parse(await arcadePlaces(studio).open(JSON.stringify([workspaceId]), t("studio.arcade.workshop"), ""))
      if (Array.isArray(key) && typeof key[1] === "string") openArcadeWorkshop({ workspaceId, conversationId: key[1] })
    } catch { showToast({ kind: "error", message: t("studio.core.panelCouldNotBeDisplayed") }) }
  }
  // One tool at a time has the place beside the chat: the video editor puts its work away first.
  const replace = creative?.replace
  const begin = !studio ? undefined : !creative ? () => void start() : replace && (() => replace(() => void start()))
  return { visible: open && creative.visible, open: open ? creative.toggle : begin }
}

/**
 * Which tools this project's bar shows. A project without a type shows what it always
 * did. A tool that is open, was opened before, or holds something never disappears.
 */
export function useCodevalancheStudioProjectTools(workspaceId: string | null | undefined, busy: Readonly<Partial<Record<CodevalancheStudioProjectTool, boolean>>>) {
  const setup = useCodevalancheStudioProjectSetup(workspaceId), game = useGameWorkshop()
  const live = CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => busy[tool] || tool === "game" && game.visible)
  const fresh = setup ? live.filter(tool => !setup.used?.includes(tool)).join() : ""
  useEffect(() => {
    if (workspaceId && setup && fresh) writeCodevalancheStudioProjectSetup(workspaceId, { ...setup, used: CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => setup.used?.includes(tool) || fresh.split(",").includes(tool)) })
  }, [workspaceId, setup, fresh])
  const shows = (tool: CodevalancheStudioProjectTool) => !setup || tool === "files" || setup.tools.includes(tool) || !!setup.used?.includes(tool) || live.includes(tool)
  return { setup, game, shows,
    add: (tool: CodevalancheStudioProjectTool) => { if (workspaceId && setup) writeCodevalancheStudioProjectSetup(workspaceId, { ...setup, tools: [...setup.tools, tool] }) } }
}

/** The end of the bar in a project with a type: its game workshop, and the tools it does not show yet. */
export function CodevalancheStudioProjectToolsEnd({ tools, side, buttonClass, offered, onOpen }: {
  tools: ReturnType<typeof useCodevalancheStudioProjectTools>
  side: "left" | "right"
  buttonClass: (open: boolean) => string
  offered: (tool: CodevalancheStudioProjectTool) => boolean
  onOpen: (tool: CodevalancheStudioProjectTool) => void
}) {
  const { t } = useCodevalancheStudioLocalization()
  if (!tools.setup) return null
  const { game } = tools, Game = NEW_PROJECT_TOOL_LOOKS.game
  const hidden = CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => !tools.shows(tool) && offered(tool))
  return <>
    {tools.shows("game") ? <SimpleTooltip side={side} label={t(Game.label)} suppressed={game.visible}>
      <Button variant="unstyled" size="unstyled" type="button" className={buttonClass(game.visible)} data-testid="codevalanche-pane-bar-game"
        aria-pressed={game.visible} aria-label={t(Game.label)} aria-disabled={!game.open || undefined} onClick={game.open}>
        <Game.Icon aria-hidden className="size-[var(--cv-icon-lg)]" />
      </Button>
    </SimpleTooltip> : null}
    {hidden.length ? <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="unstyled" size="unstyled" type="button" className={buttonClass(false)} data-testid="codevalanche-pane-bar-more" aria-label={t("studio.projectKind.addTool")} title={t("studio.projectKind.addTool")}>
          <Ellipsis aria-hidden className="size-[var(--cv-icon-lg)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start">
        <DropdownMenuLabel>{t("studio.projectKind.addTool")}</DropdownMenuLabel>
        {hidden.map(tool => { const { Icon, label } = NEW_PROJECT_TOOL_LOOKS[tool]
          return <DropdownMenuItem key={tool} data-testid={`add-tool-${tool}`} onSelect={() => { tools.add(tool); if (tool === "game") game.open?.(); else onOpen(tool) }}><Icon aria-hidden />{t(label)}</DropdownMenuItem> })}
      </DropdownMenuContent>
    </DropdownMenu> : null}
  </>
}

/** Beside the title: what the project makes, and a way to change it. Nothing for a project that never chose. */
export function CodevalancheStudioProjectKindMenu({ workspaceId }: { workspaceId: string }) {
  const { t } = useCodevalancheStudioLocalization(), setup = useCodevalancheStudioProjectSetup(workspaceId)
  if (!setup) return null
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" size="sm" data-testid="project-kind-menu" className="shrink-0 gap-1 px-2 text-[var(--cv-fg-muted)]" title={t("studio.projectKind.menu")}
        aria-label={`${t("studio.projectKind.menu")}: ${t(NEW_PROJECT_KIND_LOOKS[setup.kind].label)}`}>
        {t(NEW_PROJECT_KIND_LOOKS[setup.kind].label)}<ChevronDown aria-hidden className="size-[var(--cv-icon-sm)]" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      <DropdownMenuLabel>{t("studio.projectKind.menu")}<span className="block font-normal normal-case tracking-normal">{t("studio.projectKind.menuHint")}</span></DropdownMenuLabel>
      <DropdownMenuRadioGroup value={setup.kind} onValueChange={value => { const kind = CODEVALANCHE_STUDIO_PROJECT_KINDS.find(item => item === value)
        if (kind && kind !== setup.kind) writeCodevalancheStudioProjectSetup(workspaceId, { ...setup, kind, tools: CODEVALANCHE_STUDIO_PROJECT_KIND_TOOLS[kind] }) }}>
        {CODEVALANCHE_STUDIO_PROJECT_KINDS.map(kind => { const { Icon, label } = NEW_PROJECT_KIND_LOOKS[kind]
          return <DropdownMenuRadioItem key={kind} value={kind} data-testid={`project-kind-${kind}`}><Icon aria-hidden />{t(label)}</DropdownMenuRadioItem> })}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

/** The type on a project's card. */
export function CodevalancheStudioProjectKindTag({ workspaceId }: { workspaceId: string }) {
  const { t } = useCodevalancheStudioLocalization(), setup = useCodevalancheStudioProjectSetup(workspaceId)
  if (!setup) return null
  const { Icon, label } = NEW_PROJECT_KIND_LOOKS[setup.kind]
  return <span data-testid="project-kind-tag" className="inline-flex shrink-0 items-center gap-1 text-platform-caption text-[var(--cv-fg-muted)]"><Icon aria-hidden className="size-[var(--cv-icon-sm)]" />{t(label)}</span>
}
