"use client"

import type { ReactNode } from "react"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"

// Keep the same frame and controls mounted during source inspection. Render
// source as plain text only while visible, including for large HTML documents.
export function CodevalancheStudioLiveArtifact({ children, source, showSource, published = false }: {
  children: ReactNode
  source: string
  showSource: boolean
  published?: boolean
}) {
  return <>
    {showSource && <pre tabIndex={0} data-testid={published ? "page-source" : "artifact-source"} aria-label={t("studio.artifacts.code")}
      dir="ltr" className="m-0 min-h-0 flex-1 overflow-auto bg-[var(--ui-code-bg)] p-4 font-mono text-platform-caption leading-relaxed whitespace-pre-wrap text-[var(--ui-code-fg)] [overflow-wrap:anywhere]"><code>{source}</code></pre>}
    <div className={showSource ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"} aria-hidden={showSource} inert={showSource}>
      {children}
    </div>
  </>
}
