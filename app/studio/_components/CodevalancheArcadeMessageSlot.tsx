"use client"

import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { lazy, Suspense, type ReactNode } from "react"
import { Transcript, type ArcadeMessageRow, type ArcadeTranscriptScope, type TranscriptGame } from "./codevalancheArcadeTranscriptContext.ts"

const Card = lazy(() => import("./CodevalancheArcadeMessage").catch(() => ({
  default: ({children}: TranscriptGame) => <details><summary>{ARCADE_NAME}</summary>{children}</details>,
})))

export function ArcadeTranscript(props: ArcadeTranscriptScope & { children: ReactNode }) {
  return <Transcript.Provider value={props}>{props.children}</Transcript.Provider>
}

// Preserve the native localized status, urgency and key. Only the spoken
// answer is shortened, before Markdown normalization strips the underscores.
export function arcadeAnnouncement<T extends { assistantMessage?: string | null } | null>(projection: T) {
  return projection?.assistantMessage?.trimStart().startsWith("ARCADE_BUILD_")
    ? { ...projection, assistantMessage: ARCADE_NAME } : projection
}

export function arcadeMessage(row: ArcadeMessageRow, text: string, original: ReactNode, piece?: { last: boolean } | null) {
  const body = piece ? row.body ?? text : text
  if (row.role === "user" ? !body.startsWith('IDEA "') : !body.trimStart().startsWith("ARCADE_BUILD_")) {
    if (row.isStreaming && body && "ARCADE_BUILD_".startsWith(body.trimStart())) return null
    return original
  }
  return <Suspense fallback={piece && !piece.last ? null : <span aria-busy="true">{ARCADE_NAME} …</span>}>
    <Card row={row} body={body} last={piece?.last ?? true}>{original}</Card>
  </Suspense>
}
