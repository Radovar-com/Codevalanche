"use client"

import { useId, type ComponentProps, type ReactNode } from "react"
import { Card, CardTitle } from "@/components/ui/card"
import { StatusPill } from "@/components/ui/status"
import { cn } from "@/lib/utils"
import { formatConversationUpdatedAt, formatConversationUpdatedAtTitle } from "./codevalancheStudioConversationData"

type Props = Omit<ComponentProps<"div">, "title" | "children"> & {
  title: string
  icon: ReactNode
  placement?: "sidebar" | "conversation"
  source?: ReactNode
  waiting?: string
  at?: string | null
  risk?: string
  ofLabel?: string
  /** Its key in the list, for a link that opens the list at this card. */
  "data-decision-place"?: string
  children?: ReactNode
}

export function CodevalancheStudioDecisionCard({ title, icon, placement = "sidebar", source, waiting, at, risk, ofLabel, className, children, ...props }: Props) {
  const headingId = useId()
  return <Card padding="none" className={cn("cv-decision-card", placement === "sidebar" && "cv-sbc cv-sb-decision", className)}
    role="article" aria-labelledby={headingId} {...props}>
    <header className="cv-decision-card-head">
      <span className="cv-decision-card-icon" aria-hidden="true">{icon}</span>
      <div className="cv-decision-card-heading">
        <CardTitle as="h4" id={headingId} className="cv-decision-card-title" tabIndex={-1} data-testid="decision-request-title">{title}</CardTitle>
        {risk || ofLabel || at ? <div className="cv-decision-card-meta">
          {risk ? <StatusPill tone="warning">{risk}</StatusPill> : null}
          {ofLabel ? <span className="cv-decision-card-count" data-testid="decision-card-of">{ofLabel}</span> : null}
          {at ? <time className="cv-sbc-time" dateTime={at} title={formatConversationUpdatedAtTitle(at)}>{formatConversationUpdatedAt(at)}</time> : null}
        </div> : null}
      </div>
    </header>
    <div className="cv-decision-card-body">
      {source || waiting ? <div className="cv-decision-card-context" data-testid="decision-card-context">
        {source ? <span className="cv-decision-card-source">{source}</span> : null}
        {source && waiting ? <span aria-hidden="true"> · </span> : null}
        {waiting}
      </div> : null}
      {children}
    </div>
  </Card>
}
