"use client"

import { lazy, Suspense } from "react"
import { Button } from "@/components/ui/button"
import { handleSegmentKeyDown } from "@/components/ui/segmented-control"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { isNewProjectFormat, isNewProjectPage, isNewProjectTemplate, NEW_PROJECT_FORMATS, NEW_PROJECT_IDEAS, readNewProjectName, type NewProjectIdea } from "./codevalancheStudioNewProject.ts"
import { NEW_PROJECT_KIND_LOOKS, NEW_PROJECT_TOOL_LOOKS } from "./codevalancheStudioNewProjectLooks.ts"
import { CODEVALANCHE_STUDIO_PROJECT_KINDS, CODEVALANCHE_STUDIO_PROJECT_TOOLS, type CodevalancheStudioProjectPurpose, type CodevalancheStudioProjectTool } from "./codevalancheStudioProjectKind.ts"
import s from "./CodevalancheStudioNewProject.module.css"

const pictures = () => import("./CodevalancheStudioNewProjectPicture")
const IdeaArt = lazy(() => pictures().then(module => ({ default: module.NewProjectIdeaArt })))
const GameName = lazy(() => pictures().then(module => ({ default: module.NewProjectGameName })))

type NewProjectStart = {
  kind: CodevalancheStudioProjectPurpose
  idea: NewProjectIdea | null
  /** The tools ticked for an empty project. */
  added: readonly CodevalancheStudioProjectTool[]
  /** The person chose: the name no longer changes the choice. */
  picked: boolean
  /** The word of the name that chose, shown beside the question. */
  word: string
}
export const NEW_PROJECT_START: NewProjectStart = { kind: "code", idea: null, added: [], picked: false, word: "" }

export function followNewProjectName(start: NewProjectStart, name: string, t: Parameters<typeof readNewProjectName>[1]): NewProjectStart {
  if (start.picked) return start
  const said = readNewProjectName(name, t)
  return { ...start, kind: said?.kind ?? "code", idea: said?.idea ?? null, word: said?.word ?? "" }
}

/** What the project makes, and an optional place to start from. */
export function CodevalancheStudioNewProjectStart({ id, start, onChange }: { id: string; start: NewProjectStart; onChange(next: NewProjectStart): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const { kind, idea, added } = start
  const ideas = NEW_PROJECT_IDEAS[kind]
  const choose = (next: Partial<NewProjectStart>) => onChange({ ...start, picked: true, word: "", ...next })
  const note = kind === "empty" ? t("studio.newProject.note.empty")
    : isNewProjectFormat(idea) ? t("studio.newProject.note.video", { ratio: NEW_PROJECT_FORMATS[idea].ratio })
    : isNewProjectTemplate(idea) ? t("studio.newProject.note.game")
    : t(idea ? "studio.newProject.note.message" : "studio.newProject.note.optional")
  return <section>
    <div className={s.question}><b id={`${id}-what`}>{t("studio.newProject.what")}</b><span role="status">{start.word ? t("studio.newProject.picked", { word: start.word }) : ""}</span></div>
    <div className={s.kinds} role="radiogroup" aria-labelledby={`${id}-what`} onKeyDown={handleSegmentKeyDown}>
      {CODEVALANCHE_STUDIO_PROJECT_KINDS.map(value => { const { Icon, label } = NEW_PROJECT_KIND_LOOKS[value]
        return <Button key={value} type="button" variant="unstyled" size="unstyled" role="radio" data-segment="" data-testid={`new-project-kind-${value}`}
          aria-checked={kind === value} tabIndex={kind === value ? 0 : -1} className={s.kind} onClick={() => choose(value === kind ? {} : { kind: value, idea: null })}>
          <Icon aria-hidden /><b>{t(label)}</b></Button> })}
    </div>
    <div className={s.ideas} data-of={kind} key={kind} role="group" aria-label={t(ideas.length ? "studio.newProject.startFrom" : "studio.newProject.tools")}>
      {ideas.map(value => <Button key={value} type="button" variant="unstyled" size="unstyled" aria-pressed={idea === value} data-testid={`new-project-idea-${value}`}
        className={s.idea} onClick={() => choose({ idea: idea === value && start.picked ? null : value })}>
        <span className={s.art} aria-hidden="true"><Suspense fallback={null}><IdeaArt idea={value} /></Suspense></span>
        <b>{isNewProjectFormat(value) ? NEW_PROJECT_FORMATS[value].name : isNewProjectPage(value) ? t(`studio.newProject.idea.${value}`)
          : isNewProjectTemplate(value) ? <Suspense fallback="…"><GameName id={value} /></Suspense> : null}</b></Button>)}
      {ideas.length ? null : CODEVALANCHE_STUDIO_PROJECT_TOOLS.filter(tool => tool !== "files").map(tool => { const { Icon, label } = NEW_PROJECT_TOOL_LOOKS[tool]
        const on = added.includes(tool)
        return <Button key={tool} type="button" variant="unstyled" size="unstyled" aria-pressed={on} data-testid={`new-project-tool-${tool}`} className={s.tool} onClick={() => choose({ added: on ? added.filter(other => other !== tool) : [...added, tool] })}><Icon aria-hidden /><b>{t(label)}</b></Button> })}
    </div>
    <p className={s.note} data-testid="new-project-note">{note}</p>
  </section>
}
