"use client"

import { createContext, type ReactNode } from "react"
import type { CodevalancheStudioConversationReadModelTurn as Turn } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection"

// What the message slot and the card it loads on demand both need.
export type ArcadeTranscriptScope = { workspaceId: string; conversationId: string; locale: string; turns: readonly Turn[] }
export type ArcadeMessageRow = Pick<Turn, "id" | "role"> & {
  workspaceId: string; conversationId: string | null; isStreaming?: boolean; messageBody?: string; body?: string
}
export type TranscriptGame = { row: ArcadeMessageRow; body: string; last: boolean; children: ReactNode }
export const Transcript = createContext<ArcadeTranscriptScope | null>(null)
