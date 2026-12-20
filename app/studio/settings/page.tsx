import { redirect } from "next/navigation"

export const dynamic = "force-dynamic"

type StudioSettingsPageProps = {
  searchParams: Promise<{
    workspaceId?: string
    conversationId?: string
    project?: string
    section?: string
  }>
}

// Settings is now a client-side dialog mounted on the studio page. This route
// is kept only as a redirect so old bookmarks/links land back in the studio
// instead of 404'ing. The `section` query param is intentionally dropped —
// deep-linking to a specific settings section is no longer supported.
export default async function CodevalancheStudioSettingsPage({ searchParams }: StudioSettingsPageProps) {
  const resolvedSearchParams = await searchParams
  const params = new URLSearchParams()
  if (resolvedSearchParams.workspaceId) {
    params.set("workspaceId", resolvedSearchParams.workspaceId)
  }
  if (resolvedSearchParams.conversationId) {
    params.set("conversationId", resolvedSearchParams.conversationId)
  }
  if (resolvedSearchParams.project) {
    params.set("project", resolvedSearchParams.project)
  }
  const query = params.toString()
  redirect(query ? `/studio?${query}` : "/studio")
}
