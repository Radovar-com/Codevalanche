"use client"

import { useState } from "react"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { BusyIndicator } from "@/components/ui/screen-states"
import { RadioCards } from "@/components/ui/radio-cards"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { MixPlatform } from "../../../lib/desktop/video/model.ts"
import { BoardFrame } from "./CodevalancheStudioHomeBoards"
import { openCodevalancheStudioNewProject } from "./codevalancheStudioNewProjectDoor.ts"
import { startStudioVideo } from "./codevalancheStudioVideoOpen.ts"
import { names, PlatformMark, platforms } from "./video/ui.tsx"
import { VideoCover } from "./video/VideoCard.tsx"

const NEW_PROJECT = " new"
const looks = { tiktok: "closeUp", reels: "closeUp", shorts: "wholeFrame", youtube: "widescreen" } as const

/** Pages > New video: where it will be watched, in which project. Opens an empty montage; no message is sent. */
export function CodevalancheStudioNewVideo(input: {
  projects: readonly { readonly id: string; readonly name: string }[]
  /** The project that already has videos, when there is one. */
  suggestedProject?: string
  onBack: () => void
  /** Asked before the video's conversation is made. */
  mayStart: (workspaceId: string) => boolean
  onStarted: (workspaceId: string, conversationId: string) => void
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [format, setFormat] = useState<MixPlatform | "">("")
  const [chosen, setChosen] = useState(input.suggestedProject ?? "")
  const [state, setState] = useState<"idle" | "starting" | "failed">("idle")
  const project = input.projects.find(item => item.id === chosen) ?? input.projects[0]
  const starting = state === "starting"
  const title = t("studio.video.new")
  async function start() {
    if (!format || !project || starting || !input.mayStart(project.id)) return
    setState("starting")
    try {
      input.onStarted(project.id, await startStudioVideo({ workspaceId: project.id, title, format }))
    } catch (error) {
      // eslint-disable-next-line no-console -- the raw cause stays in the log; the person sees the localized sentence
      console.debug("[mix] new video", error)
      setState("failed")
    }
  }
  return <BoardFrame testId="board-new-video" title={title} subtitle={t("studio.video.newBody")}
    page="new-video" path={[{ label: t("studio.artifacts.pages"), onClick: input.onBack }]}>
    <RadioCards className="cv-video-formats" ariaLabel={t("studio.mix.record.chooseFormat")} value={format} onValueChange={setFormat}
      options={platforms.map(platform => ({
        value: platform,
        preview: <VideoCover video={{ poster: "/mix/landscape.svg", format: platform, lengthMs: 0 }} />,
        label: <span className="mt-2 block" data-testid={"new-video-" + platform}>
          <span className="flex items-center gap-2"><PlatformMark platform={platform} /><bdi>{names[platform]}</bdi></span>
          <span className="block text-platform-caption text-[var(--cv-fg-muted)]">{t(`studio.mix.preset.${looks[platform]}`)}</span>
        </span>,
      }))} />
    <div className="flex flex-wrap items-center gap-3">
      <span id="new-video-project" className="text-platform-label">{t("studio.remaining.project")}</span>
      <Select value={project?.id ?? ""} onValueChange={value => { if (value === NEW_PROJECT) openCodevalancheStudioNewProject(() => {}, { kind: "video", idea: format || null }); else setChosen(value) }}>
        <SelectTrigger aria-labelledby="new-video-project" data-testid="new-video-project" className="w-64 max-w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {input.projects.map(item => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
          <SelectItem value={NEW_PROJECT}>{t("studio.core.newProject")}</SelectItem>
        </SelectContent>
      </Select>
      <Button data-testid="new-video-start" disabled={!format || !project} aria-busy={starting || undefined} onClick={() => void start()}>
        {starting && <BusyIndicator size="sm" decorative />}
        {format ? t("studio.video.start", { format: names[format] }) : t("studio.mix.record.chooseFormat")}
      </Button>
    </div>
    {state === "failed" && <Banner tone="warning" className="w-fit max-w-full self-start" data-testid="new-video-failed">{t("studio.start.couldNotStartTask")}</Banner>}
  </BoardFrame>
}
