"use client"
import { Diamond } from "@/components/ui/icons"
import { isCodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import { ProviderIcon } from "./ProviderIcon.tsx"
import { AgentWorkingMark } from "./AgentWorkingMark.tsx"
import { coordinatorTaskTone } from "./codevalancheStudioCoordinatorPresentation.ts"

export function CodevalancheStudioProjectsAgentMark(input: { providerId?: string | null; state: string; working?: boolean | null }) {
  const provider = isCodevalancheProviderDriverId(input.providerId) ? input.providerId : null
  const fallback = <Diamond aria-hidden className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
  return <span className="relative inline-flex size-[var(--cv-icon-lg)] shrink-0 items-center justify-center">
    {input.working ? <AgentWorkingMark provider={provider} fallback={fallback} /> : <ProviderIcon provider={provider} fallback={fallback} />}
    <span aria-hidden className={`absolute -bottom-0.5 -end-0.5 size-1.5 rounded-full bg-current ${coordinatorTaskTone(input.state)}`} />
  </span>
}
