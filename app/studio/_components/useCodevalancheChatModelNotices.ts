"use client"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  getChatModelShortLabel,
  getChatModelIntelligenceLabel,
  type ChatModelIntelligenceLevel,
  type CodevalancheChatModelOption,
} from "@/app/studio/_components/CodevalancheStudioModelPicker"
import type { CodevalancheStudioChatModelNotice } from "@/app/studio/_components/CodevalancheStudioChatPanel"

export function useCodevalancheChatModelNotices(scopeKey: string) {
  const noticesByScopeRef = useRef<Map<string, CodevalancheStudioChatModelNotice[]>>(new Map())
  const [notices, setNotices] = useState<CodevalancheStudioChatModelNotice[]>([])

  useEffect(() => {
    setNotices(noticesByScopeRef.current.get(scopeKey) ?? [])
  }, [scopeKey])

  const clear = useCallback(() => {
    noticesByScopeRef.current.set(scopeKey, [])
    setNotices([])
  }, [scopeKey])

  const clearAll = useCallback(() => {
    noticesByScopeRef.current.clear()
    setNotices([])
  }, [])

  const record = useCallback((model: CodevalancheChatModelOption, reasoning: ChatModelIntelligenceLevel) => {
    const previous = noticesByScopeRef.current.get(scopeKey) ?? []
    const next = [
      ...previous.slice(-5),
      {
        id: buildStudioChatModelNoticeId(),
        label: studioT("studio.composer.modelChanged", { model: getChatModelShortLabel(model.label), level: getChatModelIntelligenceLabel(model, reasoning) }),
        createdAt: new Date().toISOString(),
      },
    ]
    noticesByScopeRef.current.set(scopeKey, next)
    setNotices(next)
  }, [scopeKey])

  return useMemo(() => ({
    notices,
    clear,
    clearAll,
    record,
  }), [clear, clearAll, notices, record])
}

function buildStudioChatModelNoticeId() {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `cmn_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`
}
