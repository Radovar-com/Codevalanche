/** Projects saved and optimistic rows into the plan-implementation offer entry format. */
export function buildCodevalancheStudioPlanImplementationEntries(
  saved: readonly { id: string; kind: string; body: string; status?: string | null }[],
  localEntries: readonly { id: string; role: string; body: string; status?: string | null; assistantTechnicalStatus?: string | null; errorMessage?: string | null }[],
): { readonly author: "person" | "agent" | "other"; readonly body: string; readonly failed: boolean }[] {
  const ids = new Set(saved.map(entry => entry.id))
  return [
    ...saved.map(entry => ({
      author: entry.kind === "user" ? "person" as const : entry.kind === "agent" ? "agent" as const : "other" as const,
      body: entry.body,
      failed: entry.status === "blocked",
    })),
    ...localEntries.filter(entry => !ids.has(entry.id)).map(entry => ({
      author: entry.role === "user" ? "person" as const : "agent" as const,
      body: entry.body,
      failed: entry.status === "error" || entry.assistantTechnicalStatus === "failed" || Boolean(entry.errorMessage),
    })),
  ]
}
