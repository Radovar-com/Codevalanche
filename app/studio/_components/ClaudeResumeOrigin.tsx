"use client"

import { useContext } from "react"
import Link from "next/link"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

import { ResumeOriginContext } from "./claudeResume"

export function ClaudeResumeOrigin({conversationId, id}: {conversationId: string | null; id: string}) {
  const origin = useContext(ResumeOriginContext)
  if (!origin || origin.conversationId !== conversationId || origin.firstEntryId !== id) return null
  return <p className="mb-1 text-right text-platform-caption text-[var(--cv-fg-muted)]">
    <Link href={origin.href} prefetch={false} className="hover:underline">{t("studio.resume.origin")}</Link>
  </p>
}
