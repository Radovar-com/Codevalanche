// Both sides of the conversation resolve page links in the active project.
"use client"
import type { ReactNode } from "react"
import { readArtifactLink } from "@/lib/codevalanche/workspace/codevalanchePageLink.ts"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { useStudioArtifacts } from "./CodevalancheStudioArtifactsContext.tsx"

export function CodevalancheStudioPageLink({ href, children, className }: { href: string; children?: ReactNode; className?: string }) {
  const artifacts = useStudioArtifacts()
  const target = readArtifactLink(href)
  const title = target && "boardId" in target
    ? artifacts?.boards.find(board => board.boardId === target.boardId)?.title || t("studio.artifacts.board")
    : artifacts?.pages.find(page => page.pageId === target?.pageId)?.title || t("studio.artifacts.openPage")
  const label = children && children !== href ? children : title
  if (!artifacts || !target) return <span>{label}</span>
  return <a href={href} className={className} onClick={event => {
    event.preventDefault()
    if ("boardId" in target) artifacts.openBoardId(target.boardId)
    else artifacts.openPageId(target.pageId, target.version)
  }}>{label}</a>
}
