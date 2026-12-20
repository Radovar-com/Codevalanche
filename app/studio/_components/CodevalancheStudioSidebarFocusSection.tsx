"use client"

import { useState, type ReactNode } from "react"
import { ChevronDown, ChevronRight } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"

/** A project section keeps its controls separate from the expand/collapse button. */
export function CodevalancheStudioSidebarFocusSection({ label, count, action, children, testId, groupHeader = false }: {
  label: string
  count?: string
  action?: ReactNode
  children?: ReactNode
  testId?: string
  groupHeader?: boolean
}) {
  const [expanded, setExpanded] = useState(true)
  return <section className={groupHeader ? "cv-sb-focus-section cv-sb-focus-group" : "cv-sb-focus-section"} data-testid={testId}>
    <div className={groupHeader ? undefined : "cv-sb-focus-label"}>
      <Button variant="native" size="unstyled" type="button" className={groupHeader ? "cv-sb-group-head" : "cv-sb-section-toggle cv-sb-focus-section-toggle"} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        <span className={groupHeader ? "cv-sb-group-title" : undefined}>{label}{count !== undefined ? <> <span>{count}</span></> : null}</span>
        {groupHeader ? <ChevronRight aria-hidden="true" className="cv-sb-group-chevron" /> : <ChevronDown aria-hidden="true" />}
      </Button>
      {action ? <span className="cv-sb-focus-actions">{action}</span> : null}
    </div>
    <div className="cv-sb-project-content" data-expanded={expanded} aria-hidden={expanded ? undefined : true} inert={!expanded}>
      <div className="cv-sb-project-content-inner">{children}</div>
    </div>
  </section>
}
